# 文档索引

> 本目录收录 `agy-hakimipara` 的工程设计与运维文档。快速上手请先阅读仓库根目录的 [`README.md`](../README.md)。

## 指南与基线

| 文档 | 内容 |
| --- | --- |
| [首页快速开始](../README.md) | 客户端插件安装、NapCatQQ / LLOneBot / Lagrange.OneBot 一步接入向导与独立运行指南 |
| [权限与安全规则](../RULES.md) | 四种运行模式、权限分层、九条安全沙箱铁律、双层提示词与管理命令 |
| [安全基线与威胁模型](guides/SECURITY_BASELINE.md) | 准入控制、工具沙箱、出站审计、控制台鉴权、Windows ACL 收紧与发布回归清单 |
| [发布前隐私扫描](guides/PRIVACY.md) | `npm run privacy-scan` 工作树与 Git 历史敏感信息检查规范 |
| [控制台「令牌与花费」看板](guides/TOKEN_USAGE_CONSOLE.md) | Token 用量账本、峰谷计价折算、API 接口与存储压缩机制 |
| [人格卡写作规范](../roles/README.md) | `roles/*.md` 角色设定编写指南与模式标记语法 |
| [插件开发与投稿规范](guides/EXTENSION_AUTHORING.md) | 沙箱扩展目录规范、`extension.json` 清单、`setupGuide.panelAction` 沙箱面板、`onBeforeWake` 注入、零冲突投稿与 PR 试装 |
| [仓库目录地图](FOLDER_MAP.md) | 顶层目录职责、代码与用户数据隔离结构及脚本说明 |
| [第三方组件与合规说明](../NOTICE.md) | 著作权归属、开源许可、第三方依赖与运行时网络出口说明 |
| [安全策略](../SECURITY.md) | 私密安全漏洞上报说明与部署要求 |
