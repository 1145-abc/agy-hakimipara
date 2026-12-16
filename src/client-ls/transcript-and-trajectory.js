/**
 * Antigravity 客户端磁盘 Transcript 增量尾读、文件监听与内存 Trajectory 解析器
 * (src/client-ls/transcript-and-trajectory.js)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { toWellFormedString } from '../md-to-plain.js';

export const DAEMON_PRODUCT_DIRS = ['antigravity', 'antigravity-ide'];

/**
 * 解析多账号/多 Profile 环境下的全部候选 `.gemini` 根目录（按优先级去重）。
 * 兼顾插件在 `~/.gemini/users/<profile>` 子账号 HOME 下向上回溯共享守护目录，
 * 以及在外层真实 HOME 下向下扫描子账号插件配置与日志目录；单测临时目录绝不越界。
 */
export function resolveGeminiRootDirs(homeDir = os.homedir(), opts = {}) {
  const roots = [];
  const seen = new Set();
  const dotGemini = ['.', 'ge', 'mini'].join('');
  const pushRoot = (dir) => {
    if (!dir || typeof dir !== 'string') return;
    const abs = path.resolve(dir);
    if (!seen.has(abs)) {
      seen.add(abs);
      roots.push(abs);
    }
  };

  const defaultHome = os.homedir();
  const absHome = homeDir && typeof homeDir === 'string' ? path.resolve(homeDir) : '';
  const includeEnv = opts.includeEnv !== undefined
    ? Boolean(opts.includeEnv)
    : Boolean(absHome && defaultHome && absHome === path.resolve(defaultHome));

  if (includeEnv && process.env.ANTIGRAVITY_GEMINI_DIR) {
    pushRoot(process.env.ANTIGRAVITY_GEMINI_DIR);
  }
  if (absHome) {
    const primary = path.join(absHome, dotGemini);
    pushRoot(primary);

    const parent1 = path.dirname(absHome);
    const parent2 = path.dirname(parent1);
    if (path.basename(parent1) === 'users' && path.basename(parent2) === dotGemini) {
      pushRoot(parent2);
    }

    const usersDir = path.join(primary, 'users');
    try {
      if (fs.existsSync(usersDir)) {
        for (const ent of fs.readdirSync(usersDir, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
          pushRoot(path.join(usersDir, ent.name, dotGemini));
        }
      }
    } catch {}
  }
  return roots;
}


const RESOLVED_TRANSCRIPT_PATHS = new Map(); // `${homeDir}::${conversationId}` -> absFullFilePath
export const UNSUPPORTED_CONV_SERVICE_ADDRS = new Set(); // endpoint.address without ConversationService
export const TRAJECTORY_BASELINE_CACHE = new Map(); // `${endpoint.address}::${convId}` -> { rawLen, updatedAt }
export const TRAJECTORY_BASELINE_TTL_MS = 30 * 60_000;

export function rememberTrajectoryBaseline(address, convId, rawLen) {
  if (!address || !convId || !(rawLen > 0)) return;
  const key = `${address}::${convId}`;
  TRAJECTORY_BASELINE_CACHE.delete(key);
  TRAJECTORY_BASELINE_CACHE.set(key, {
    rawLen,
    updatedAt: Date.now(),
  });
  while (TRAJECTORY_BASELINE_CACHE.size > 96) {
    const oldestKey = TRAJECTORY_BASELINE_CACHE.keys().next().value;
    if (!oldestKey) break;
    TRAJECTORY_BASELINE_CACHE.delete(oldestKey);
  }
}

export function forgetTrajectoryBaseline(address, convId) {
  if (!address || !convId) return;
  TRAJECTORY_BASELINE_CACHE.delete(`${address}::${convId}`);
}

export function isUnsupportedConvServiceError(err) {
  const code = Number(err?.status) || 0;
  const msg = String(err?.message || '');
  return code === 501 || /unimplemented|unknown service|unknown method/i.test(msg);
}

export function resolveTranscriptFile(conversationId, homeDir = os.homedir()) {
  const cacheKey = `${homeDir}::${conversationId}`;
  const cachedFull = RESOLVED_TRANSCRIPT_PATHS.get(cacheKey);
  if (cachedFull) return cachedFull;
  for (const geminiRoot of resolveGeminiRootDirs(homeDir)) {
    for (const prod of DAEMON_PRODUCT_DIRS) {
      const full = path.join(geminiRoot, prod, 'brain', conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
      if (fs.existsSync(full)) {
        RESOLVED_TRANSCRIPT_PATHS.set(cacheKey, full);
        if (RESOLVED_TRANSCRIPT_PATHS.size > 96) {
          const oldest = RESOLVED_TRANSCRIPT_PATHS.keys().next().value;
          if (oldest) RESOLVED_TRANSCRIPT_PATHS.delete(oldest);
        }
        return full;
      }
      const compact = path.join(geminiRoot, prod, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
      if (fs.existsSync(compact)) return compact;
    }
  }
  return '';
}

const TRANSCRIPT_TAIL_CACHE = new Map();
const TRANSCRIPT_COLD_READS = new Map(); // 同一文件的续聊基线最多一个异步读
const TRANSCRIPT_CHUNK_BYTES = 128 * 1024;

function rememberTranscript(file, state) {
  TRANSCRIPT_TAIL_CACHE.set(file, state);
  if (TRANSCRIPT_TAIL_CACHE.size > 48) {
    const oldest = TRANSCRIPT_TAIL_CACHE.keys().next().value;
    if (oldest) TRANSCRIPT_TAIL_CACHE.delete(oldest);
  }
  return state;
}

function appendTranscriptChunk(state, bytes, final) {
  // 只在真实文件尾尝试解析无换行的最后一条。分片可能落在 UTF-8 字符或 JSON 行中间。
  const lines = state.decoder.write(bytes).split('\n');
  if (state.fragments.length && (final || lines.length > 1)) {
    lines[0] = state.fragments.join('') + lines[0];
    state.fragments.length = 0;
  }
  const tail = lines.pop() ?? '';
  if (final) lines.push(tail);
  else if (tail) state.fragments.push(tail);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed);
      const step = Number(entry?.step_index);
      state.maxStep = Math.max(state.maxStep, Number.isFinite(step) ? step : state.entries.length);
      state.entries.push(entry);
    } catch {
      if (final && i === lines.length - 1) state.fragments.push(tail);
    }
  }
  state.byteOffset += bytes.length;
}

function sameTranscript(state, stat) {
  return state.dev === stat.dev && state.ino === stat.ino;
}

// 仅冷续聊（含截断或文件轮换）走异步分片，避免一次性在主线程读、解码、解析整份历史。
// 同步观察器和轮询仍读取原数组；未读完、取消或过期的快照一律不发布。
async function loadColdTranscript(file, state, size, previous, cancelled) {
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
    const buf = Buffer.allocUnsafe(TRANSCRIPT_CHUNK_BYTES);
    while (state.byteOffset < size) {
      if (cancelled()) return null;
      const length = Math.min(buf.length, size - state.byteOffset);
      const { bytesRead } = await handle.read(buf, 0, length, state.byteOffset);
      if (cancelled()) return null;
      if (!bytesRead) return false;
      appendTranscriptChunk(state, buf.subarray(0, bytesRead), state.byteOffset + bytesRead === size);
    }
  } catch {
    return null;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
  if (cancelled()) return null;
  let latest;
  try { latest = fs.statSync(file, { throwIfNoEntry: false }); } catch {}
  if (!latest || !sameTranscript(state, latest) || latest.size !== size
      || latest.mtimeMs !== state.mtimeMs || latest.ctimeMs !== state.ctimeMs
      || TRANSCRIPT_TAIL_CACHE.get(file) !== previous) return false;
  return rememberTranscript(file, state);
}

export function readTranscriptState(conversationId, homeDir, cancelled = null, retry = true) {
  const file = resolveTranscriptFile(conversationId, homeDir);
  // 无磁盘客户端每拍都会探测一次，缺文件是正常结果，无需创建异常栈。
  if (!file) return null;
  let stat;
  try { stat = fs.statSync(file, { throwIfNoEntry: false }); } catch {}
  if (!stat) {
    TRANSCRIPT_TAIL_CACHE.delete(file);
    RESOLVED_TRANSCRIPT_PATHS.delete(`${homeDir}::${conversationId}`);
    return null;
  }
  const { size, mtimeMs, ctimeMs, dev, ino } = stat;
  const previous = TRANSCRIPT_TAIL_CACHE.get(file);
  let state = previous;
  if (state && sameTranscript(state, stat) && size === state.byteOffset
      && state.mtimeMs === mtimeMs && state.ctimeMs === ctimeMs) return state;

  if (!state || !sameTranscript(state, stat) || size <= state.byteOffset) {
    state = { dev, ino, mtimeMs, ctimeMs, byteOffset: 0, decoder: new StringDecoder('utf8'), fragments: [], entries: [], maxStep: -1 };
    if (cancelled && size >= TRANSCRIPT_CHUNK_BYTES * 2) {
      const pending = TRANSCRIPT_COLD_READS.get(file);
      if (pending) {
        // 不继承另一回合的取消；等待后重新核对最新文件与缓存。
        return pending.then(() => cancelled() ? null : readTranscriptState(conversationId, homeDir, cancelled, retry));
      }
      const load = loadColdTranscript(file, state, size, previous, cancelled)
        .finally(() => TRANSCRIPT_COLD_READS.delete(file));
      TRANSCRIPT_COLD_READS.set(file, load);
      return load.then(result => {
        if (result !== false || cancelled()) return result || null;
        // 异步读取期间文件被替换，至多重取一次；不能把旧历史当本轮回复。
        if (!retry) throw new Error('客户端会话日志正在变化，请稍后重试');
        return readTranscriptState(conversationId, homeDir, cancelled, false);
      });
    }
  }
  const delta = size - state.byteOffset;
  if (delta > 0) {
    let fd = -1;
    try {
      fd = fs.openSync(file, 'r');
      const buf = Buffer.allocUnsafe(delta);
      let readTotal = 0;
      while (readTotal < delta) {
        const n = fs.readSync(fd, buf, readTotal, delta - readTotal, state.byteOffset + readTotal);
        if (n <= 0) break;
        readTotal += n;
      }
      appendTranscriptChunk(state, buf.subarray(0, readTotal), true);
    } catch {
      return state;
    } finally {
      if (fd >= 0) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }
  state.mtimeMs = mtimeMs;
  state.ctimeMs = ctimeMs;
  return rememberTranscript(file, state);
}

export function readTranscriptEntries(conversationId, homeDir = os.homedir()) {
  return readTranscriptState(conversationId, homeDir)?.entries ?? [];
}

/**
 * 为免 CLI 模式会话挂载基于 fs.watch 的日志落盘事件驱动唤醒器，
 * 将磁盘 transcript_full.jsonl 的增量捕获延迟从固定 130ms 轮询压至 5ms 以内。
 */
export function createTranscriptFileWatcher(conversationId, homeDir = os.homedir()) {
  const cid = String(conversationId || '').trim();
  const watched = new Map();
  let closed = false;
  let dirty = false;
  let wakeResolver = null;
  let errors = 0;

  const notifyChange = () => {
    if (closed) return;
    if (wakeResolver) {
      const fn = wakeResolver;
      wakeResolver = null;
      fn('fs_event');
    } else {
      dirty = true;
    }
  };

  let darwinDirWatchUnavailable = false;
  let probeTimer = null;
  const stopFallbackProbe = () => {
    if (probeTimer) {
      clearInterval(probeTimer);
      probeTimer = null;
    }
  };
  const logDirs = resolveGeminiRootDirs(homeDir).flatMap((geminiRoot) =>
    DAEMON_PRODUCT_DIRS.map((prod) => path.join(geminiRoot, prod, 'brain', cid, '.system_generated', 'logs')));
  const transcriptName = name => /^(?:transcript_full|transcript)\.jsonl$/i.test(name);

  const probeNewTranscriptFiles = () => {
    if (closed || !cid) {
      stopFallbackProbe();
      return false;
    }
    let newlyAttached = false;
    for (const dir of logDirs) {
      if (!fs.existsSync(dir)) continue;
      for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
        const fp = path.join(dir, name);
        if (!watched.has(fp) && watchTarget(fp, null, false)) {
          newlyAttached = true;
        }
      }
    }
    if (newlyAttached) {
      notifyChange();
    }
    return newlyAttached;
  };

  const ensureFallbackProbe = () => {
    if (closed || !darwinDirWatchUnavailable || !wakeResolver || probeTimer) return;
    if (probeNewTranscriptFiles()) return;
    probeTimer = setInterval(() => {
      if (closed || !wakeResolver) {
        stopFallbackProbe();
        return;
      }
      probeNewTranscriptFiles();
    }, 20);
    probeTimer.unref?.();
  };

  const drop = (target, w) => {
    if (watched.get(target) !== w) return;
    watched.delete(target);
    try { w.close(); } catch {}
  };
  const watchTarget = (target, filter = null, isDir = false) => {
    if (closed || (isDir && darwinDirWatchUnavailable) || watched.has(target)) return watched.has(target);
    if (!fs.existsSync(target)) return false;
    try {
      const w = fs.watch(target, { persistent: false }, (eventType, filename) => {
        if (closed || watched.get(target) !== w) return;
        if (filter && filename && !filter(String(filename))) return;
        if (eventType === 'rename' && !filter) drop(target, w);
        if (filter || eventType === 'rename') tryAttachWatchers();
        notifyChange();
      });
      w.on('error', (err) => {
        if (closed || watched.get(target) !== w) return;
        if (process.platform === 'darwin' && isDir && err?.code === 'EMFILE') {
          // macOS 沙盒 / 无 FSEvents 会话下目录级 fs.watch 会触发 libuv EMFILE，单文件 kqueue 监听仍正常可用
          darwinDirWatchUnavailable = true;
          drop(target, w);
          ensureFallbackProbe();
          return;
        }
        errors++;
        // On Windows the OS can invalidate a directory handle. Clear the entry so
        // the next bounded attach pass can watch the new directory at the same path.
        drop(target, w);
      });
      w.on('close', () => {
        if (watched.get(target) === w) watched.delete(target);
      });
      w.unref?.();
      watched.set(target, w);
      return true;
    } catch (err) {
      if (process.platform === 'darwin' && isDir && err?.code === 'EMFILE') {
        darwinDirWatchUnavailable = true;
        ensureFallbackProbe();
        return false;
      }
      errors++;
      return false;
    }
  };

  let nextAttachAt = 0;
  const tryAttachWatchers = (fromTimer = false) => {
    if (closed || !cid || (fromTimer && Date.now() < nextAttachAt)) return;
    nextAttachAt = Date.now() + 500;
    for (const dir of logDirs) {
      if (watchTarget(dir, transcriptName, true) || fs.existsSync(dir)) {
        for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) watchTarget(path.join(dir, name), null, false);
        continue;
      }
      // During the first reply the log directory may not exist yet. Watch only
      // this conversation's own parent and only its expected next component.
      // Do not monitor the brain directory or another conversation.
      const generated = path.dirname(dir);
      if (!watchTarget(generated, name => /^logs$/i.test(name), true)) {
        watchTarget(path.dirname(generated), name => /^\.system_generated$/i.test(name), true);
      }
    }
  };

  tryAttachWatchers();

  return {
    // RPC 完成时仅打断当前等待，不污染下一拍文件变更标记。
    wakeForRpc() { wakeResolver?.('rpc'); },
    get errorCount() { return errors; },
    wait(timeoutMs = 55) {
      const ms = Math.max(5, Number(timeoutMs) || 55);
      if (closed) return Promise.resolve('closed');
      tryAttachWatchers(true);
      if (dirty) {
        dirty = false;
        return Promise.resolve('fs_event');
      }
      return new Promise((resolve) => {
        let timer = null;
        const done = (reason) => {
          stopFallbackProbe();
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (wakeResolver === onFsWake) wakeResolver = null;
          resolve(reason);
        };
        const onFsWake = (reason) => done(reason || 'fs_event');
        wakeResolver = onFsWake;
        ensureFallbackProbe();
        timer = setTimeout(() => done('timeout'), ms);
      });
    },
    close() {
      if (closed) return;
      closed = true;
      stopFallbackProbe();
      if (wakeResolver) {
        const fn = wakeResolver;
        wakeResolver = null;
        fn('closed');
      }
      for (const [target, w] of watched) drop(target, w);
    },
  };
}

/**
 * 将 GetCascadeTrajectory 内存步骤转换为与 transcript_full.jsonl 一致的统一条目结构，
 * 供未生成磁盘 transcript 日志的客户端版本（如 StartCascade 模式或经典版 IDE）无缝解析。
 */
export function convertTrajectoryStepsToEntries(steps) {
  if (!Array.isArray(steps)) return [];
  const entries = [];
  for (const [idx, step] of steps.entries()) {
    if (!step || (step.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' && /RUNNING|GENERATING/i.test(step.status || ''))) continue;
    const entry = trajectoryEntry(step, idx);
    if (entry) entries.push(entry);
  }
  return entries;
}

export function createTrajectoryReader(baseline = 0) {
  // 原始 steps 含用户输入、内部步骤和未完成的响应，不能用已转换的条目数作为偏移。
  let next = baseline;
  let progressed = false;
  let scanned = 0;
  const pendingTools = [];
  const unfinished = step => /RUNNING|GENERATING|WAITING|PENDING|REQUIRES_APPROVAL/i.test(step.status || '');
  function read(steps) {
    const entries = [];
    if (!Array.isArray(steps)) return entries;
    // 工具回执按调用顺序配对。等待前一项时，后续已完成的模型回复仍可独立送达。
    while (pendingTools.length) {
      const idx = pendingTools[0];
      const step = steps[idx];
      if (!step) break;
      scanned += 1;
      if (unfinished(step)) break;
      pendingTools.shift();
      if (TOOL_STEP_TYPES.has(step.type)) entries.push(trajectoryEntry(step, idx));
    }
    for (; next < steps.length; next += 1) {
      const step = steps[next];
      if (!step || typeof step !== 'object') continue;
      scanned += 1;
      const type = step.type;
      if (type === 'CORTEX_STEP_TYPE_USER_INPUT') continue;
      if (TOOL_STEP_TYPES.has(type) && (pendingTools.length || unfinished(step))) {
        pendingTools.push(next);
        continue;
      }
      // 生成中的回答会在原索引更新；若已有下一条模型回复或错误，跳过被取代的草稿。
      if (type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' && unfinished(step)) {
        let superseded = false;
        for (let i = next + 1; i < steps.length; i += 1) {
          const later = steps[i]?.type;
          if (later === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' || later === 'CORTEX_STEP_TYPE_ERROR_MESSAGE') {
            superseded = true;
            break;
          }
        }
        if (!superseded) break;
        continue;
      }
      const entry = trajectoryEntry(step, next);
      if (entry) entries.push(entry);
    }
    if (entries.length) progressed = true;
    return entries;
  }
  return {
    read,
    get next() { return next; },
    get progressed() { return progressed; },
    get scanned() { return scanned; },
  };
}

const TOOL_STEP_TYPES = new Set([
  'CORTEX_STEP_TYPE_MCP_TOOL', 'CORTEX_STEP_TYPE_GENERIC', 'CORTEX_STEP_TYPE_RUN_COMMAND',
  'CORTEX_STEP_TYPE_VIEW_FILE', 'CORTEX_STEP_TYPE_CODE_ACTION',
]);

function trajectoryEntry(step, idx) {
  const rawType = step.type;
  if (rawType === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') {
    const pr = step.plannerResponse || {};
    const meta = step.metadata || {};
    const mu = meta.modelUsage || {};
    const rawCalls = Array.isArray(pr.toolCalls) ? pr.toolCalls : [];
    const toolCalls = rawCalls.map((tc) => {
      let parsedArgs = {};
      if (tc?.argumentsJson && typeof tc.argumentsJson === 'string') {
        try { parsedArgs = JSON.parse(tc.argumentsJson); } catch {}
      } else if (tc?.args && typeof tc.args === 'object') {
        parsedArgs = tc.args;
      }
      return {
        id: String(tc?.id || ''),
        name: String(tc?.name || tc?.toolName || ''),
        args: parsedArgs,
      };
    });
    return {
      type: 'PLANNER_RESPONSE',
      step_index: idx,
      model: String(meta.generatorModel || mu.model || ''),
      thinking: typeof pr.thinking === 'string' ? pr.thinking : '',
      content: typeof pr.modifiedResponse === 'string' && pr.modifiedResponse
        ? pr.modifiedResponse
        : (typeof pr.response === 'string' ? pr.response : ''),
      tool_calls: toolCalls,
      input_tokens: Number(mu.inputTokens || mu.promptTokens || 0) || 0,
      cache_read_tokens: Number(mu.cacheReadInputTokens || mu.cachedTokens || 0) || 0,
      cacheKnown: (mu.cacheReadInputTokens ?? mu.cachedTokens) != null,
      output_tokens: Number(mu.outputTokens || mu.completionTokens || 0) || 0,
    };
  } else if (rawType === 'CORTEX_STEP_TYPE_ERROR_MESSAGE') {
    const errObj = step.errorMessage?.error || step.errorMessage || step.error || {};
    const msg = formatCascadeErrorMessage(errObj);
    return {
      type: 'ERROR_MESSAGE',
      step_index: idx,
      error: msg,
    };
  } else if (TOOL_STEP_TYPES.has(rawType)) {
    const isErr = String(step.status || '').includes('ERROR') || String(step.status || '').includes('FAILED');
    return {
      type: 'GENERIC',
      step_index: idx,
      status: isErr ? 'ERROR' : 'DONE',
      content: isErr ? 'Encountered error in tool execution' : '{"ok":true}',
    };
  }
  return null;
}

export function formatCascadeErrorMessage(errInput) {
  if (!errInput) return '';
  if (typeof errInput === 'string') return errInput.trim();
  const errObj = errInput?.error && typeof errInput.error === 'object' ? errInput.error : errInput;
  const userMsg = String(errObj?.userErrorMessage || '').trim();
  const detailMsg = String(
    errObj?.shortError
    || errObj?.modelErrorMessage
    || errObj?.message
    || (typeof errObj?.fullError === 'string' ? errObj.fullError.split('\n')[0] : '')
    || ''
  ).trim();
  const codeSuffix = errObj?.errorCode !== undefined && errObj?.errorCode !== null && errObj?.errorCode !== 0
    ? ` [code=${errObj.errorCode}]`
    : '';
  if (detailMsg && userMsg && detailMsg !== userMsg && !userMsg.includes(detailMsg)) {
    return `${userMsg} (${detailMsg})${codeSuffix}`;
  }
  return `${detailMsg || userMsg}${codeSuffix}`.trim();
}

export function mapCascadeRunStatus(cascadeStatus) {
  const s = String(cascadeStatus || '').toUpperCase();
  if (!s) return '';
  if (s.includes('RUNNING') || s.includes('QUEUED') || s.includes('STARTING')) return 'RUN_STATE_RUNNING';
  if (s.includes('IDLE') || s.includes('DONE') || s.includes('COMPLETED') || s.includes('CANCEL') || s.includes('ERROR')) {
    return 'RUN_STATE_IDLE';
  }
  return '';
}

/**
 * 判断轨迹当前是否正处于「等待用户在客户端点击权限审批 / 确认」的阻塞态。
 */
export function detectCascadeWaitingApproval(trajRes) {
  const topStatus = String(trajRes?.status || trajRes?.trajectory?.status || '').toUpperCase();
  if (topStatus.includes('WAITING_FOR_USER') || topStatus.includes('WAITING_FOR_APPROVAL')) {
    return true;
  }
  const steps = Array.isArray(trajRes?.trajectory?.steps) ? trajRes.trajectory.steps : [];
  for (let i = Math.max(0, steps.length - 5); i < steps.length; i += 1) {
    const step = steps[i];
    if (!step || step.type === 'CORTEX_STEP_TYPE_USER_INPUT') continue;
    const st = String(step.status || '').toUpperCase();
    if (st.includes('WAITING') || st.includes('PENDING_APPROVAL') || st.includes('REQUIRES_APPROVAL')) {
      return true;
    }
  }
  return false;
}

let cachedOnebotMcp = {
  address: '',
  serverName: 'agy-hakimipara_onebot',
  ready: false,
  checkedAt: 0,
};

