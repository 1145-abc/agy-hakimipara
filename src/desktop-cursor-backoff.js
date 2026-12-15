/**
 * 桌面悬浮桌宠光标轮询三档自适应退避纯函数 (src/desktop-cursor-backoff.js)
 *
 * - 隐藏或关闭状态：250ms 极低功耗休眠采样
 * - 近场悬停热区（窗口外扩 140px）、聚焦或气泡交互态：16ms (60Hz) 丝滑眼球跟随
 * - 鼠标静止 >=1.5s 或系统闲置 >=15s：220ms (~4.5Hz) 静默退避，消除后台常驻 ~93% IPC 与系统调用
 * - 远场移动状态：64ms (~15Hz) 平滑追踪
 */
export function computeAdaptiveCursorPollIntervalMs({
  shown = true,
  petHidden = false,
  interactive = false,
  focused = false,
  nearWindow = false,
  stationaryMs = 0,
  idleSec = 0,
} = {}) {
  if (!shown || petHidden) return 250;
  if (interactive || focused || nearWindow) return 16;
  if (idleSec >= 15 || stationaryMs >= 1500) return 220;
  return 64;
}
