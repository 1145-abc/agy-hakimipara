# Changelog

## v4.1.2 (2026-12-16)

### 正式版全量合入：人格集市与角色共创、外部微信 4.x 双桥闭环、OpenAI 生图与代理防撞墙加固、海豹跑团与短局桌游
- **OpenAI 兼容生图加固与代理瞬断防回退直连（`src/ref-image-lib.js` / `src/system-proxy.js` / `src/bridge/wake-prompt-and-scheduler.js` / `src/onebot-mcp/extended-agent-tools.js`）**：默认生图模型升级为 `gpt-image-2.6-flare`，`gpt-image-*` 自动省略不兼容的 `response_format` 参数，Base URL 留空默认回退 `https://api.openai.com/v1` 并打通唤醒提示词与 `/api/socialV2/prompt` 工具暴露，生图与 MCP 长轮询超时放宽至 `160s` / `172s`，主设参考图 `/v1/images/edits` 遇 `404/405/501` 自动降级 `/v1/images/generations`；新增 `isLocalProxyUnreachableError`，仅在本地代理端口拒绝连接（`ECONNREFUSED`）时回退直连，根除代理节点瞬断误走直连导致的 `fetch failed`。
- **外部微信 4.x 全链路兼容与端到端识图（`src/whale-wechat-adapter.js` / `src/whale-bridge-launcher.js` / `src/bridge/lifecycle-and-whale-wiring.js`）**：自适应兼容 `Webrige`（`wechatauto 1.3.0.2` 顶层扁平模块布局与 `/api/wechat/send-permission` 二次发言范围校验）与 `whale_girl`（`1.2.10`），将微信入站图片/表情包归一化暂存至 `guard-hook.mjs` 白名单目录 `STATE_DIR/media-cache/img_*`，打通 `/api/vision`、纯图片 Webhook 与 `openai-compat`/`gemini-api` 多模态直传识图，并将控制台微信接入向导默认置顶 4.x 外部桥。
- **插件分离部署安全边界、macOS 沙盒热监听回退、Antigravity 2.41+ 归档防泄与架构瘦身（`#69` / `#70`）**：修复插件代码目录与用户数据目录分离部署下默认 `cat-avatar.png` 参考图被 `guard-hook.mjs` 拦截的问题，同时保持子代理 `send_message` 护栏零放宽（`#69`）；修复 macOS Seatbelt / 无 `FSEvents` 会话下目录级 `fs.watch` 报 `EMFILE` 导致免 CLI 日志唤醒与扩展分宿主热监听退化的问题（自动无损切换单文件 `kqueue` + 目录差量快照探测，`src/client-ls/transcript-and-trajectory.js` / `src/extensions-loader.js` / `src/plugin-host.js`）；修复 Antigravity 2.41+ 归档会话泄漏、离线视觉缓存盲拒写入、动态壁纸引擎与主题按钮令牌（`#70`）；修复重载插件不重启 `bridge.js` 与合并转发内嵌视频可见性，并将四大核心模块（`wake-prompt` / `mux-notice` / `extensions-loader` / `bridge.js`）模块化拆分压降至 CI 上限以下。
- **人格集市（`agy-soul`）与多模态角色共创工坊**：兼容 `agy-soul-cards` 人格集市、YAML Frontmatter + `{{char}}`/`{{user}}` 宏引擎、角色×伙伴隔离羁绊手账、角色卡多模态共创写卡/改卡（SHA-256 乐观锁）、桌宠头像与生图本人主设同步及零服务器 Discussions 热度引擎。
- **海豹核心（SealDice）六维跑团引擎与短局群聊桌游**：内置零依赖 0-Token 跑团骰娘（JSON/YAML 牌堆、55+ 词条 `.find` 规则速查词典、跨群卡/自动 DB/`&武器宏`、D&D 5e 法术位与短长休、FATE/无限/DX3/暗影狂奔骰池、`.team` 小队面板与 `.log` 染色剧本导出）及入座分流短局桌游状态机（50 道海龟汤、120 组谁是卧底、数字炸弹）。

## v4.1.1-beta.4 (2026-12-15)

### 海豹核心（SealDice）六维全量对标与进阶跑团引擎补齐
- **零依赖跑团规则速查词典（`src/trpg-helpdoc.js`）**：新增 `.find <词条>` / `.help <词条>` / `.查询` 本地 BM25 + CJK 双字切分检索引擎；内置 55+ 条 CoC 7（技能/孤注一掷/燃运/理智疯狂/重伤濒死/恐惧症/躁狂症）与 D&D 5e SRD（法术/状态/专注/借机/休整）核心词条，支持高置信度直出全文与多候选 `.find #序号` 翻页，并兼容 JSON / YAML 自定义词典包热导入（`trpg-docs/`）。
- **卡内变量代骰、自动 DB 与 `&武器宏`（`src/trpg-dice-pools-and-copy.js` / `src/trpg-dice.js`）**：支持 `.st &手枪=1d10+2` 武器伤害宏录入与导出、`.r 1d3+db` 根据 `STR+SIZ` 自动推导克苏鲁伤害加值、`.r {手枪}+2` 属性/宏变量展开（内置 4 层递归防死循环护栏）以及 `.st hp20/28` 斜杠上限快捷录卡。
- **D&D 5e 战斗与休整资源闭环**：新增 `.buff`（`hp+N` 临时生命护盾在 `.st hp-X` 时优先抵伤、`--over` 穿透护盾、以及技能临时检定修正）、`.ss` / `.法术位` 与 `.cast` / `.施法`（1~9 环可视化法术位管理）、`.短休`（生命骰回血封顶）与 `.长休`（一键回满 HP、恢复全部法术位、清空临时护盾/BUFF/死亡豁免并自动刷新 `.sn` QQ 群名片）。
- **多规则体系 0-Token 骰池**：原生支持 FATE / Fudge 命运骰（`.r 4df`）、无限恐怖 / 新黑暗世界（`.ww 10a8`）、双重十字 DX3（`.dx 8c8+2` 暴击波次与全 1 大失败）与暗影狂奔（`.rsr 10` 成功数与 Glitch 失误判定）。
- **小队面板、真随机起名、同群多骰避让与 0-Token 口癖文案（`src/trpg-team-and-names.js`）**：新增 `.team`（`join` / `add` / `rm` / `clr` / `draw` / `call` 及 `.team ra <技能>` 全队一键集体检定）、`.name [cn|en|jp]` 与 `.namednd [7大奇幻族裔]` 真随机姓名生成、`.botlist` 同群多骰防互刷与 `@其他骰子` 自动静默避让（同时支持 `@本骰娘 .指令` 前缀解包）、以及 `.setcopy`（`standard` / `neko` / `keeper`）0-Token 本地口癖播报文案。
- **控制台可视化工作台升级（`public/partials/07-social-engine.html` / `public/views/social-v2-addons.js`）**：新增 0-Token 口癖文案选择器、规则词典包上传与实时试搜、网页粘贴 `.st`/JSON 快捷导卡器、以及 `.log` 跑团日志控制台内按角色自动分色剧本预览器。

## v4.1.1-beta.3 (2026-12-15)

### 外部微信 4.x 桥托管启动器、Phase 2 出站闭环与多图看图防落盘修复
- **外部微信 4.x 桥接托管启动器（`src/whale-bridge-launcher.js` / `public/partials/02-onboarding.html` / `public/views/onboarding.js`）**：只读自动扫描 `Webrige`（`wechatauto 1.3.0.2`）与 `whale_girl`（`1.2.10`），在 `<STATE_DIR>/whale-bridge-managed/` 下零侵入生成沙盒配置（默认 `WEBRIGE_UIA_ONLY = False` 后台零抢焦点发送），支持退出码 `7` 自动热拉起与脱敏运行日志环。
- **微信 4.x Phase 2 出站队列与虚拟 OneBot 传输层（`src/whale-wechat-adapter.js`）**：补齐 `/api/stickers/{gate,pending,claim,ack,cancel}`、`/api/reminders/{due,ack}`、`/api/care{/due,/sent,}`、`/api/pat/ack` 与 `/api/wechat/whale/bridge-actions/{due,ack}`，并通过 `asOneBotTransport()` 无缝接入主桥多通道分发。
- **防空头承诺护栏与微信专属 MCP 工具（`src/empty-promise-guard.js` / `src/onebot-mcp/extended-agent-tools.js`）**：拦截有口头承诺却漏调工具的空回复并触发单轮自动补救；新增 `wechat_pat`（微信拍一拍）与 `wechat_send_file`（受 `cat-workspace` / `brain` / `media-cache` 真实路径沙盒与敏感审计保护）。
- **多图 MCP 内联预算与落盘看图放行（`src/media-normalize.js` / `src/client-ls-runner.js` `#68`）**：`qq_get_message_images` 引入 `120 KB` 总内联字节预算、零依赖纯 Node PNG 降采样兜底（`shrinkPngInPureNode`）与 `imageIndex` 单图高清放大；同步合入 `main` `#68` 允许当前会话对 MCP 卸载临时媒体 `media_*` 条件调用 `read_file`。

### 海豹核心（SealDice）兼容 0-Token 跑团骰娘底座
- **海豹格式 JSON / YAML 牌堆引擎（`src/trpg-deck.js`）**：支持 `.draw` / `.draw keys` / `.draw list` / `.draw reload`，完整兼容 `::权重::` / `[::权重::]`、不放回子牌堆 `{牌组}` 与放回引用 `{%牌组}` / `#{DRAW-牌组}`、`_` 前缀隐藏子牌堆、`[1d6]` 内联骰表达式与 `{$t玩家}` 占位符；内置塔罗牌、今日运势、今天吃什么、调查线索牌堆，支持控制台可视化热导入与网页试抽。
- **跨群多角色卡与自动群名片同步（`src/trpg-dice.js`）**：新增 `.pc`（`new` / `tag` / `load` / `save` / `list` / `show` / `del` / `unbind`）跨群角色卡实时血量/理智同步、`.st export` 标准导卡备份串导出、以及 `.sn`（`coc` / `dnd` / `auto` / `off` / 自定义模板）属性变动自动联动 OneBot `setGroupCard`。
- **双人对抗、代骰、先攻推进与规则扩展**：新增 `.rav` / `.rcv` CoC 7 双人对抗检定、全检定指令 `@群友` 代骰、`.init next` / `.init ed` 战斗轮先攻行动指针推进、`.set coc|dnd` 与 `.ds` D&D 5e 死亡豁免检定、以及 `.bot on|off` 分群静默开关。
- **跑团日志录制与多格式导出（`src/trpg-log.js`）**：新增 `.log`（`new` / `on` / `off` / `end` / `stat` / `list` / `get` / `del`），默认自动过滤括号开头的场外话（OOC），支持控制台一键导出纯文本剧本 TXT、海豹染色器兼容 JSON（`version: 100`）与独立排版 HTML。
- **AI KP 带团与动态只读 MCP 门控打通（`src/v2-hybrid-speedup.js` / `src/routes/trpg.js`）**：在群聊 `scopedReadOnlyMcp: "auto"` 模式下识别跑团意图按需解锁 `qq_roll_dice` 与 `qq_trpg_sheet`，扩展 `draw_deck` 抽牌与 `init_next` 推进动作，并将 KP 公屏骰点与扣血调整自动记入活跃跑团日志。

### 短局群聊桌游状态机（海龟汤 / 谁是卧底 / 数字炸弹）
- **入座玩家精准分流（`src/tabletop-games.js`）**：单群维护活跃牌桌座位表（`.上桌` / `.退桌` / `.牌桌` / `.散桌`），未入座旁观群友正常水群 100% 零拦截零打扰，入座玩家括号场外话与 TRPG 骰子指令原样直通。
- **15 分钟无操作自动散桌与跨重启快照持久化**：每次有效桌内交互自动顺延定时器并原子落盘 `tabletop-active.json`，进程热重启后按剩余时间无缝续接牌桌；超时自动揭晓未完汤底/卧底词底/隐藏炸弹并释放入座分流。
- **50 汤 + 120 组卧底词对本地大题库与自定义题包（`src/tabletop-builtin-bank.js` / `src/routes/tabletop.js`）**：内置 50 道分级精选海龟汤（含 3 级 0-Token 提示、AI 人设汤主 `【汤底揭晓】` 自动结案与离线本地关键词双模裁判）、120 组 8 大领域谁是卧底词对（支持 3~12 人、白板模式、私聊受阻自动群内引导 `.查词`、防抢话轮流描述、私聊暗投与平票 PK）及 `.数字炸弹`（开口中）0-Token 短局游戏；支持 `.json` / `.yaml` 自定义题包热导入并加装 Agent 令牌 `403` 防偷看护栏。

## v4.1.1-beta.2 (2026-12-15)

- **微信 4.x / Docker 外部桥接兼容网关**：新增 `src/whale-wechat-adapter.js` 与 `src/routes/whale-wechat-routes.js`，支持外部微信 Webhook 推送、心跳探活与控制台接入向导可视化配置。

## v4.1.1-beta.1 (2026-12-14)

- 合入微信并发通道 8 项修复与 `AGENTS.md` 生图指引优化，修复 Windows CRLF 单元测试兼容。
