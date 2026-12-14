# FluidSynth · AI 编曲工坊 (`fluidsynth-composer` v1.2.0)

零控制台改码的自包含 AI 编曲插件：严格遵守 Antigravity 控制台的无密钥沙箱隔离与 QQ 会话零信任守卫（不改动主插件任何代码），通过「纯文本乐谱协议 + 插件后台 FluidSynth/FFmpeg 渲染 + 用户显式授权 OneBot HTTP 发曲」实现端到端在 QQ 群/私聊里写歌并发送音频。

## 核心工作流（尊重控制台默认安全边界）

1. **QQ 会话纯文本写谱（不触碰沙箱红线）**  
   猫猫在 QQ 会话里保持纯文本回复，不调用外部 MCP 或本地文件工具；当角色卡包含本插件提供的 `[HAKIMI_SCORE]` 乐谱协议提示词时，猫猫会在回复末尾附带紧凑的乐谱 JSON。
2. **后台异步编译与高音质渲染**  
   插件通过控制台标准 `onAfterReply` 钩子捕获 `[HAKIMI_SCORE]`（需用户显式开启），在后台异步使用内置纯 JS MIDI 编译器 (`midi-engine.mjs`) 生成标准 `.mid`，并调用已下载的 **FluidSynth** 与 **MuseScore_General** 音色库渲染为 `.wav`（本机有 FFmpeg 时自动响度归一化转码为 `.mp3`）。
3. **用户显式授权的 OneBot HTTP 发曲**  
   在插件设置中显式开启「授权插件直连本机 OneBot 发曲」并填入本机回环 OneBot HTTP 地址（如 `http://127.0.0.1:3000`）与 Token 后，渲染完成的成品会自动投递回当前 QQ 群/私聊（优先群文件/私聊文件，不支持时可降级 QQ 语音条）。
4. **即开即用的快捷指令**  
   - `/编曲 [雨夜|八音盒|lofi|冒险]`：立即用内置多轨示例曲目渲染并发送到当前聊天
   - `/曲目列表`：查看产物目录内最近生成的音频与 MIDI 编号
   - `/发曲 <序号>`：将已有成品重新投递到当前聊天
   - `/编曲帮助`：查看当前引擎、OneBot 授权与自动渲染开关状态

## 隐私与安全声明

- **默认全关、显式同意**：`enableAutoRenderFromReply`、`enableOneBotDelivery`、`allowWriteHostMcpConfig` 默认均为 `false`，仅在用户主动配置并保存后生效。
- **SSRF 与路径隔离**：OneBot HTTP 地址默认仅允许 `127.0.0.1` / `localhost` 回环地址；发送文件严格校验位于 `outputDir` 内且不超过 20MB。
- **沙箱边界尊重**：`registerMcp` 默认仅部署 `mcp/server.py` 并生成可复制 JSON；除非用户在设置里主动勾选授权并手动填写 `hostMcpConfigPath`，否则绝不尝试写入宿主目录。

## 版权与开源合规说明

本插件包仅包含原创纯文本源码（`index.mjs`、`midi-engine.mjs`、`renderer.mjs`、`unzip.mjs`、`mcp/server.py`、`mcp/pyproject.toml`），不随包分发任何第三方二进制文件或音色库：

| 组件 | 协议 | 官方来源 |
|---|---|---|
| FluidSynth 合成器 (`v2.6.3`) | **LGPL-2.1** | https://github.com/FluidSynth/fluidsynth/releases |
| MuseScore General 音色库 (`.sf3` / `.sf2`) | **MIT** | https://ftp.osuosl.org/pub/musescore/soundfont/MuseScore_General/ |
| FFmpeg（可选，仅导出 `.mp3` 时使用） | **LGPL / GPL** | https://ffmpeg.org/download.html |
