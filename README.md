# AGY哈基米控制台 · 官方插件市场索引分支 (`mods-registry`)

> 本分支为独立 orphan 分支，托管 `LeisureLake/agy-hakimipara` 插件商店的精选扩展包与 `index.json` 索引。
> 所有 `test-*` 仅测试用占位包均已剔除；每个扩展包均通过 `scripts/market-check.mjs` 静态安全与能力审计。

- 索引地址：`https://raw.githubusercontent.com/LeisureLake/agy-hakimipara/mods-registry/index.json`
- 收录插件数：**7**

| 插件 ID | 名称 | 版本 | 归属模块 / 胶囊 | 权限声明 | 包体积 |
|---|---|---|---|---|---|
| `cat-farm` | 猫猫农场（测试中） | `1.2.2` | `daily` (猫猫农场（测试中）) | `filesystem, network, onebot` | `1785489 B` |
| `fluidsynth-composer` | FluidSynth · AI 编曲工坊 | `1.3.0` | `daily` (AI 编曲工坊) | `process, filesystem, network, onebot` | `41121 B` |
| `heybox-community` | 小黑盒社区 · 逛贴、游戏库与记忆联动 | `1.1.0` | `channels` (小黑盒社区) | `network, filesystem` | `31199 B` |
| `live-keyword-watch` | 日常围观 · 关键词哨兵 | `1.0.0` | `daily` (关键词哨兵) | `none` | `2744 B` |
| `ops-ping-doctor` | 调试运维 · 回声诊断 | `1.0.0` | `ops` (回声诊断) | `none` | `2133 B` |
| `overview-quick-notes` | 运行总览 · 快捷备忘 | `1.0.0` | `daily` (快捷备忘) | `none` | `2617 B` |
| `persona-fortune` | 猫猫形象 · 今日运势签 | `1.0.0` | `daily` (今日运势签) | `none` | `2608 B` |

## 安装与试装

- **商店一键安装**：打开 AGY哈基米控制台 → **「插件商店」** 搜索对应插件点击安装或更新即可生效，无需修改控制台源码。
- **未合并 PR / 社区仓库试装（`v4.1.6+`）**：在「插件商店」远端导入输入框直接填写 `pr:<编号>`（如 `pr:78`）、GitHub PR / 仓库 / Gist 链接或 HTTPS `.zip` 地址，即可一键安全试装。

## 开发与投稿规范（v4.1.6+）

> 完整规范请查阅主分支文档：[插件开发与投稿规范 (EXTENSION_AUTHORING.md)](https://github.com/LeisureLake/agy-hakimipara/blob/main/docs/guides/EXTENSION_AUTHORING.md)

- **目录必填文件**：`extensions/<id>/` 下必须包含 `extension.json`、`index.mjs`（或 `index.js`）、`README.md`、`LICENSE`，且 `extension.json` 的 `id` 需匹配 `/^[a-z][a-z0-9-]{1,39}$/` 并与目录名一致（禁止软链接、代码混淆与硬编码密钥）。
- **模块与能力对齐**：`module` 须填 `daily`（日常工作台）/ `behavior`（聊天行为）/ `channels`（接入与频道）/ `ops`（管理与运维）；`capabilities` 数组必须与源码用到的 `network` / `filesystem` / `process` / `dynamic-code` / `plugin-config` / `onebot` / `external-mcp` 严格对齐。
- **v4.1.6+ 通用扩展原语**：支持通过 `setupGuide.panelAction` + `postMessage` 在控制台内嵌 `<iframe sandbox="allow-scripts">` 可视化面板（HTML ≤ 512KB，物理隔离 Token），以及在 `hooks.onBeforeWake` 中依据 `isOwnerSession` 与 `recentUserText` 按话题按需返回 `extraPrompt`（闲聊 0 额外 Token）。
- **零冲突投稿（推荐）**：在控制台「插件商店 → 发布到 GitHub MOD 仓库」免先安装直选源码或 `.zip` 提交纯源码 PR（仅改动 `extensions/<id>/*`，合并后由 Actions 自动打包更新 `packages/`、`index.json` 与本文件）；也支持提交标题以 `[MOD投稿]` 开头的 Issue 并上传 `.zip` 附件由机器人自动审计上架。
