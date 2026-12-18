# Changelog

## v4.1.11 (2026-12-18)

- 微信状态轮询不再加载整份联系人；联系人支持搜索和每页 50 条分页，保留现有记录和权限。
- 默认角色预设不再指定 Gemini 小猫，已有自定义角色保留；聊天按需注入听歌和闹钟说明，网易云一起听关闭时不再注册专用工具（#88）。
- ComfyUI 默认横图与竖图分别提升至 1280×720 和 720×1280；方图与自定义固定宽高不变（#89）。
- Windows 初始化不再反复改写内容相同的运行时配置，并在更新期间避免守护进程重启 Bridge（#91）。
- Windows Bridge 后台唤醒 AGY CLI 时不启动 CLI 自动更新器，手动运行和更新不变（#94）。

## v4.1.10 (2026-12-18)

- 修复 Antigravity Client-LS 工具长时间无结果时整轮卡住的问题。普通工具默认 150 秒，识别到的慢速生图、视频工具默认 300 秒；等待人工授权不计时，不自动切换模型。
- QQ 历史上下文查询支持 QQ 原生 `messageId`，保留 `eventId` 查询及原有会话访问限制（#92）。

## v4.1.9 (2026-12-17)

- 修复普通会话在宽松模式下调用 Swarm 留言板工具时重复要求授权；保守策略与猫猫沙箱不变。
- 修复 ComfyUI 未填写 seed 时固定出图种子为 0；默认随机，显式填写 0 仍然有效。

## v4.1.5 (2026-12-17)

### Web 壁纸 MCP 分块防断连、长期记忆原地归档与摘要保鲜、辅助会话归档闭环及液态玻璃交互与性能优化
- **Web 壁纸 MCP 超帧熔断与分块加载加固（PR #74 / #76，`src/mcp-console-app.js` / `src/routes/wallpaper-routes.js` / `src/wallpaper-engine.js` / `public/views/wallpaper-prism.js`）**：为 `qq_cat_api_proxy` 新增 3 MiB 单帧硬熔断守卫，`/api/ui-prefs/wallpaper/web-bundle` 支持 384 KiB 分块传输与超大包静态预览平滑降级，修复内嵌 MCP 模式下大体积 Web 壁纸击穿 JSON-RPC 行长上限导致侧边栏断连消失的问题；同步支持含空格/中文 URI 路径解码、CSS/JS 原文安全内联与独立 `Audio` 静音音量联动。
- **壁纸弹窗基线对齐与动图防重播（`public/styles/base.css` / `public/styles/liquid-glass.css` / `public/views/wallpaper-prism.js`）**：修正全站弹窗与表单行 `label` / `.meta` 垂直基线对齐及「轮播间隔」折行；壁纸列表结构未变时原地同步选中态且 URL 未变时不重赋 `img.src`，消除点击底栏静音/音量导致 GIF 从首帧重播的问题。
- **长期记忆原地归档零跳动、全站滚动保位与画像摘要自动保鲜（`public/views/core.js` / `public/views/memory*.js` / `src/memory/`）**：新增 `withPreservedScroll` 与 `handleDetailFactAction` 原地 DOM 归档/恢复/删除，解决第三列位移与滚动条重置及窄屏 `.mem-sidebar-pane` 叠层；画像表增量迁移 `summary_source` / `relation_source` 字段区分 AI 生成与手动编辑，支持随最新偏好与梗自动刷新公开/私聊摘要并严格保护人工修改。
- **Antigravity 2.41+ `semantic-aux` 辅助会话沙盒归档闭环（`src/bridge/aux-runtime-wiring.js` / `src/client-ls-runner.js`）**：为 `semantic-aux` 补齐 `rawEnvelope` / `registerSandbox` 沙盒标记，并在 `SendUserCascadeMessage` 非 404 异常分支补齐 `rearchiveDeferredAfterStop()`，消除侧边栏「运行中」会话残留与群聊协议前缀污染。
- **横向切页去残影、液态玻璃底部 Dock 防跳动与 GPU 降载优化（`public/views/router.js` / `public/views/liquid-glass.js` / `public/views/social-v2-proactive-and-groups.js`）**：移除横向切页 `.lg-tab-pop-exit` 双页叠画；修复切换动态壁纸后 WebGL 画布残留、底部 Dock 字重变化与缩放过冲引起的点击跳动（补齐 `scrollbar-gutter: stable` 与 `overflow: clip`）；跳过无固定透镜面板时的空跑 WebGL FBO 与滚动期聚光灯重绘，并加固跨平台 TTS 缓存清理与 Windows UTF-8 单测稳定性。

## v4.1.4 (2026-12-17)

### 控制台界面全面重构瘦身、液态玻璃滑块交互升级、空间日程/TTS/微信 4.x 修复与主人私聊外部扩展
- **控制台信息架构精简与开发者模式分层（`public/partials/` / `public/views/` / `public/styles/liquid-glass.css`）**：下线一代仿真模式前端入口与历史隐藏残留，合并表情包发送概率滑块；新增「开发者模式」开关，将高级行为参数、Prompt 开销诊断、底层折叠条与工具调用日志收拢至开发视图；强化 `Ctrl+K` 设置级全站同义词搜索与高亮跳转，运行总览新增 4×2 网格「核心能力」快捷开关卡。
- **侧栏导航与底部 Dock 重构、液态玻璃分段滑块升级**：移除侧栏分组「展开更多」折叠按钮直接完整呈现；「调试与运维」更名为「设置与维护」，「群聊与白名单」与「访问与安全」合并为「群聊与权限」并归入底部 Dock 切换、移至「机器人接入」下方，独立拆分「微信接入」专属页；移除旧版 `aboutme-gemini` 与 `gemini-rig` 桌宠皮肤及底层接口（仅保留 CrossPet 与自设头像）。
- **总览与发言模式紧凑排版与液态玻璃控件升级**：运行总览「正常接话 / 静默模式」升级为双选项液态玻璃分段滑块；发言模式与上下文瘦身护栏精简卡片高度与冗余小字，水话过滤与严格度、上下文 4 开关及核心滑块改为单行紧凑排布；「消息合并与回复节奏」三档按钮升级为液态玻璃分段滑块并与「语音自动转文字」开关右对齐同排；扩展玩法新增单行液态玻璃分段栏（基米求真 / QQ 空间 / TRPG 跑团 / 短局桌游）并隐藏重复卡头。
- **空间日程说说 #71、自动转语音幽灵双发与 Whale 4.x 托管修复（`src/bridge/` / `src/tts-engine.js` / `src/whale-bridge-launcher.js`）**：修复 QQ 空间日程说说触发异常（#71）、自动转语音超时回退导致文字与语音幽灵双发，以及 Whale 微信 4.x 托管引导 `exit(7)` 循环与 UIA 阻塞问题。
- **主人 QQ 私聊可选外部角色与记忆扩展接口（PR #72，`src/owner-context.js` / `docs/guides/OWNER_CONTEXT.md`）**：支持按需启用独立的主人私聊上下文扩展并复用统一扩展生命周期管理。

## v4.1.3 (2026-12-16)

### 精选梗库免审导入、遇陌生新梗自动联网秒查、防“CPU烧了”长考救援、全量 Bug 修复与五刀消息提速
- **内置精选热梗包一键免审导入与多格式批量导入导出（`src/slang-packs.js` / `src/routes/slang-admin-routes.js` / `public/views/slang-security.js`）**：内置 5 大精选零毒化热梗包（哈基米与猫猫热梗、二次元/B站/V圈与装扮收藏集标签、游戏/二游抽卡/电竞黑话、当代互联网生活热梗、群聊高频缩写，含「哈基米、南北绿豆、叮咚鸡、大狗叫、阿西噶、曼波」等 60+ 高频词条），支持控制台一键免审批直接入库生效；同时支持 JSON 数组、JSON 键值映射表、TSV/CSV、Markdown 列表及 `词条：含义` 纯文本粘贴或文件批量导入与 JSON 导出，并自动过敏感凭据与高危词硬护栏。
- **遇陌生新梗自动联网秒查与防“CPU烧了”长考熔断救援（`src/web-search.js` / `src/v2-hybrid-speedup.js` / `src/bridge/mux-pending-and-notices.js` / `src/whale-wechat-adapter.js`）**：扩展宿主 `<lookup type="web" query="..."/>` 极速联网代查，并在 `<lookup type="slang" query="..."/>` 本地词库未命中时自动回退公开网页与百科检索（`slang.onlineLookup` 默认开启），打通 Client-LS、AGY CLI、OpenAI/Gemini 外部 API、QQ 与微信 4.x 全通道；自动剥离 `[夏川玥玥收藏集_晕了]`、`[妮莉安表情包_哭哭]` 等装扮表情转写标签提取纯净查梗词，并在短句日常接梗意外触发防长思考熔断（`thinkingGuardTripped`）时自动转为「联网查梗 + 单轮极速接梗续写」，告别群友玩梗对暗号时回复“CPU 想冒烟了”。
- **零审批自动学梗流水线与控制台快捷台（`src/bridge/slang-runtime.js` / `src/routes/social-v2-wait-and-inspect.js` / `public/partials/08-access-ops-market.html`）**：开启 `autoConfirm` 时将候选提取研究门槛降至 `1` 次，支持 `qq_slang_submit` 附安全释义免审直转 `confirmed`，并在控制台「黑话词库」页新增「一键开启全自动学梗免审批」与「联网查梗并直接入库」快捷面板。
- **多图消息防落盘紧凑预算与读图“左右互搏”死锁根治（`src/routes/social-v2-wait-and-inspect.js` / `src/media-normalize.js` / `cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs` / `cat-workspace/AGENTS.md`）**：同条消息含 2 张及以上图片时将内联总原始字节预算收紧至 `78 KB`（约 `104 KB` Base64）并跳过额外附带 `selfReferenceImage`（防止 2 张图膨胀为 3 张突破客户端 `~145 KB` 截断线），同时加强紧凑压缩档位并补齐 macOS GUI 最小 `PATH` 下 Homebrew `ffmpeg` 自动发现与系统 `/usr/bin/sips` 零依赖兜底；在 `guard-hook.mjs` 中原生兼容 `file` URI 形态的落盘 `media_*` / `output.txt` 读取，并在 `AGENTS.md` 与 `qq_get_message_images` 返回头中明确标注当前会话 `media_*` 已免弹窗预授权及 `imageIndex=1..N` 逐张内联兜底，彻底消除“多图落盘 + 禁读本机文件”左右互搏。
- **全量巡检 Bug 清零、五刀端到端消息提速与双端跑团/桌游同权**：修复微信 4.x `streamFirstBubble` 默认值与掩码丢失、含手账/表情/拍一拍标签时流式首泡重复发送、微信 `/reset` 与 `/new` 未旋转底层 AI 会话、`get_group_member_list` 跨群泄露私聊好友及数字 ID/原始 `wxid` 白名单双兼容，并为 `WhaleWeChatIdStore` 加装 `1.5s` `statSync` 节流缓存与紧凑 JSON 持久化；落地微信首泡流式直出 + 托管桥防抖降至 `380ms/1800ms`、外部多模态单回合直通内联图片 + 非直通 `Promise.all` 并发识图、Client-LS 深度思考期动态延长首泡冲刺 + 落盘后零 RPC 轮询、`smartMergeCadence` 路由保真及微信 KV-Cache 静态前缀稳定化；同时为微信 4.x 补齐 0-Token 海豹 TRPG（含 `.rh` 暗骰私发）与短局桌游（含 AI 汤主 `【汤底揭晓】` 自动收桌）免 `@` 同权运行。
- **反“屎山”四大核心模块职责拆分与 29 项 CI 行数硬护栏（`scripts/check-all.mjs`）**：将 `client-ls-runner.js`（`2801 -> 1392` 行）、`whale-wechat-adapter.js`（`3111 -> 2132` 行）、`trpg-dice.js`（`3057 -> 2030` 行）与 `console-admin.js`（`1985 -> 1721` 行）拆出 6 个高内聚子模块，并将 CI 物理行数硬预算扩容收紧至 29 项、回归测试套件扩容至 93 组。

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
