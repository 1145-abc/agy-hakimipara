# Beta.80 Perf 04 · 编曲工坊进程隔离

默认沙箱模式下，主程序在导入模块前按目录分配宿主。商店安装的 `fluidsynth-composer` 目录独占一个 Node 子进程，其他插件继续共享原进程。编曲命令、钩子、设置与动作留在同一进程，复用会话状态。停用或卸载后重载会释放专用进程。手动改名的目录不会命中此规则。

跨宿主分发按注册顺序执行，按连续宿主分组，各段只传匹配的配置并共用调用时间预算。命令发生通信异常时停止分发，避免重复执行。编曲宿主超时退出后，下次调用按原加载清单恢复，多个并发请求共用一次恢复。退出会丢失该宿主的内存状态，未完成动作不会自动重放。手动热重载仍重启两边。

## 查看运行状况

在插件商店的已安装页面刷新插件运行诊断。每个宿主显示状态、PID、在途数、超时与恢复次数、RSS 和累计 CPU 时间。资源数据取自最近一次响应，进程重启后重新累计。共享宿主的资源数值属于全部普通插件。单插件耗时与错误次数另列。外部 FluidSynth、FFmpeg 等进程未计入，未设置系统资源配额。

## 本地验证

- `node --test scripts/test-extension-market.mjs scripts/test-market-frontend.mjs` 通过 29 项。覆盖跨宿主顺序、同步阻塞、并发恢复、随仓编曲包安装、读取提示词和卸载。
- `node --test --test-name-pattern="extensions-loader|extensions-and-stickers|sandboxed plugin host" scripts/test-second-batch.mjs scripts/test-v2-hybrid-architecture.mjs` 通过 4 项。
- `node scripts/prompt-replay-eval.mjs` 四组通过。全量检查在隐私扫描阶段遇到基线已有的 4 处告警，未完成后续阶段。

对照实验使用同一版本的两种目录分配方式。模拟渲染动作写出开始标记，随后同步阻塞 300 ms。主进程每 5 ms 检查标记，发现后计时调用普通插件的 /ping。各预热 1 次、测量 5 次。共享进程中位数 295.56 ms，独立进程 0.40 ms。此实验只衡量无依赖命令的等待时间。需要编曲前台钩子的聊天仍会等待，CPU、内存和磁盘仍由系统共享。未执行真实音频渲染、外网下载或在线聊天压测。
