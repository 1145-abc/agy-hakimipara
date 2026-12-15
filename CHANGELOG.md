# Changelog

## v4.1.1-beta.3 (2026-12-15)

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
