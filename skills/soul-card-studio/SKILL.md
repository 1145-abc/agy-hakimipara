---
name: soul-card-studio
description: 与用户共创、编写、修改、回滚或打包分享 AGY哈基米角色卡（Soul Card Studio · 兼容 SparkBubble/agy-soul-cards YAML Frontmatter 规范、专属头像与生图本人参考图同步）。当用户发来一张角色图片或一句话设定想一起写卡、调教人设台词、恢复旧版角色卡、检查角色卡隐私或打包投稿到人格集市时激活此技能。
---

# Soul Card Studio · 角色卡多模态共创与集市投稿指南

本技能采用**零常驻 MCP Token** 架构：无需注册任何额外常驻工具，直接结合你的多模态看图能力与本插件内置的 `scripts/soul-card-cli.mjs` 即可完成「看图写卡 → 乐观锁安全落盘 → 绑定头像与生图本人参考图 → 指定会话试聊 → 隐私自检与投稿打包」全链路闭环。

## 1. 写卡工艺规范（薄专业面具 · Gemineko 范式）

除非用户明确要求重度戏剧旁白，否则默认遵循高自然度的即时通讯写卡工艺：

1. **YAML Frontmatter + `{{char}}` / `{{user}}` 宏结构**：
   ```markdown
   ---
   schemaVersion: 1
   id: rooftop-kuro
   kind: character
   name: 屋顶黑猫
   tagline: 蹲在天台吹晚风、嘴硬心软的夜行猫搭档
   anchor: 屋顶黑猫：金瞳黑毛夜行猫搭档，嘴上克制嫌麻烦、行动永远接住 {{user}}；纯对话不写星号动作旁白，只在首尾轻露猫系尾音。
   defaultMode: companion
   tags: [猫系, 日常搭档, 薄专业面具]
   author: 创作者署名
   license: CC-BY-4.0
   version: 1.0.0
   ---
   # {{char}}
   ...
   ```
2. **一句话高密度 `anchor`（灵魂锚点，30~90 字）**：浓缩视觉记忆点、核心性格反差与说话声线边界。在 QQ / 微信 / 桌宠长对话的省流续聊轮次中，系统会常驻注入该 `anchor` 防止人设漂移。
3. **禁星号/括号舞台动作旁白，首尾轻露特征**：不写 `*摇尾巴*`、`（歪头）` 等动作旁白，把性格藏进句式节奏与用词选择里；口癖或角色语气词只在打招呼和收尾放松时自然轻露，排查正事或认真倾听时干脆利落零杂音。
4. **3 组声线校准对话示例**：使用 `{{user}}` 与 `{{char}}` 编写「日常闲聊」「认真做事/排错」「深夜陪伴/被夸奖」三组短消息对话校准样本。

## 2. 标准 CLI 共创工作流（乐观锁防误覆盖）

在插件代码目录（或通过绝对路径调用 `scripts/soul-card-cli.mjs`）执行以下命令：

### 步骤 A：查看现有角色卡与获取乐观锁 `sha256`
- 列出全部本地角色卡、当前全局人格与会话专属覆写：
  ```bash
  node scripts/soul-card-cli.mjs list
  ```
- 修改已有角色卡前，**必须先执行 `inspect` 读取最新内容与 `sha256`**：
  ```bash
  node scripts/soul-card-cli.mjs inspect --name "角色名"
  ```

### 步骤 B：写卡 / 改卡落盘（自动保存 `before_cli_edit` 历史快照）
- 将共创好的完整 Markdown 写入临时文件后安全落盘，可一步绑定用户发来的图片作为角色头像、同步到生图工作室「本人」主设参考图，并设为全局生效或仅绑定某个试聊会话（如 `desktop:pet`、`private:QQ号`、`group:群号`）：
  ```bash
  node scripts/soul-card-cli.mjs write \
    --name "屋顶黑猫" \
    --file "/tmp/rooftop-kuro.md" \
    --expected-sha256 "<inspect返回的sha256，新建时省略>" \
    --avatar "/path/to/user-image.png" \
    --avatar-credit "原作者或 AI 生成说明" \
    --sync-self-ref \
    --session "desktop:pet"
  ```
  - 若返回 `code: "ERR_ROLE_SHA256_MISMATCH"`（退出码 `2`），说明用户刚刚在控制台编辑过该卡：请重新 `inspect` 合并用户的修改后再写回，切勿盲目 `--force` 覆盖用户心血。

### 步骤 C：版本历史回滚（保留当前绑定头像）
- 当用户觉得“上一版台词更可爱，但头像想保留现在这张”时，从 `inspect` 的 `snapshots` 列表中取 `id` 一键恢复：
  ```bash
  node scripts/soul-card-cli.mjs rollback --name "屋顶黑猫" --snapshot "<snapshotId>"
  ```

### 步骤 D：分享给朋友或导出 `agy-soul-cards` 集市投稿包
1. 先跑隐私与画师署名自检（自动扫描管理员 QQ 号、手机号、本机用户路径、密钥凭据以及 `author` / `license` / `avatarCredit`）：
   ```bash
   node scripts/soul-card-cli.mjs share-check --name "屋顶黑猫"
   ```
2. 打包生成符合 `https://github.com/SparkBubble/agy-soul-cards` 目录结构（`cards/characters/<slug>/meta.json` + `card.<lang>.md` + `avatar.<ext>` + `SUBMISSION_CHECKLIST.md`）的标准 `.zip` 投稿包：
   ```bash
   node scripts/soul-card-cli.mjs export-pack \
     --name "屋顶黑猫" \
     --author "作者昵称" \
     --license "CC-BY-4.0" \
     --avatar-credit "画师署名或 AI 二创说明" \
     --auto-redact \
     --out "./agy-soul-card-rooftop-kuro.zip"
   ```

### 步骤 E：管理角色专属羁绊印象与第一人称手账（猫的记忆隔离层）
- 查看或写入该角色对主人的第一人称专属印象、称呼与手账日记（按 `角色 × 对话伙伴` 严格物理隔离，切卡不串味）：
  ```bash
  node scripts/soul-card-cli.mjs diary --name "屋顶黑猫" --nickname "夜猫子搭档" --impression "总是熬夜改代码但每次都会记得给我留小鱼干的人" --add "今天陪Ta三分钟定位了空指针 bug，收工时风很舒服。"
  ```
