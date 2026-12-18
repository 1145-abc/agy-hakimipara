/**
 * 运行时数据目录与隔离沙箱初始化模块
 *
 * 设计目标：
 * 1. 当作为 Antigravity 客户端插件（Sidecar）运行时，配置、会话状态、角色卡与隔离工作区统一存放在
 *    ~/.gemini/agy-hakimipara/ 下，与插件源码仓库彻底分离：
 *    - 升级/重装插件不会丢失用户的白名单、Token、黑话词库与猫猫记忆；
 *    - 插件源码仓库内永远不产生 config.json 或 state/，从根源杜绝个人隐私与 API 泄露。
 * 2. 支持通过环境变量 QQ_CAT_DATA_DIR 覆盖数据目录（方便多开或单元测试沙箱隔离）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 插件/代码包根目录（只读模板、静态控制台页面、MCP 脚本与内置贴纸所在位置） */
export const CODE_ROOT = path.resolve(__dirname, '..');

// v4.1.9 的完整原厂预设（统一 BOM/换行后计算），避免把手改过的文件当成默认模板。
const LEGACY_STOCK_AGENTS_SHA256 = 'cd3ac4a9039b4b08c296ef3d3560fbc956acd5b9c63d31a22b1d03eea0ac02a6';
function isLegacyStockAgentsPrompt(text) {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  return createHash('sha256').update(normalized).digest('hex') === LEGACY_STOCK_AGENTS_SHA256;
}

/** 读取用户自定义的跨盘数据目录指针（~/.gemini/agy-hakimipara-datadir.json） */
export function readDataDirRedirect(homeDir = os.homedir()) {
  const pointerFile = path.join(homeDir, '.gemini', 'agy-hakimipara-datadir.json');
  try {
    if (!fs.existsSync(pointerFile)) return '';
    const raw = JSON.parse(fs.readFileSync(pointerFile, 'utf8').replace(/^\uFEFF/, ''));
    const target = String(raw?.dataDir || '').trim();
    return target ? path.resolve(target) : '';
  } catch {
    return '';
  }
}

/** 解析可写运行时数据目录 */
export function resolveDataDir(explicitDir = '') {
  const fromArg = String(explicitDir || '').trim();
  if (fromArg) return path.resolve(fromArg);

  const redirected = readDataDirRedirect();
  const defaultHomeDataDir = path.join(os.homedir(), '.gemini', 'agy-hakimipara');

  const fromEnv = String(process.env.QQ_CAT_DATA_DIR || '').trim();
  if (fromEnv) {
    const resolvedEnv = path.resolve(fromEnv);
    // 若由尚未重启的常驻 Sidecar 传入了默认路径，而用户已配置跨盘重定向，则优先采用重定向目录
    if (!(redirected && process.env.QQ_CAT_SIDECAR_MODE === '1' && resolvedEnv.toLowerCase() === defaultHomeDataDir.toLowerCase())) {
      return resolvedEnv;
    }
  }

  if (redirected) return redirected;

  // 若当前代码目录位于 ~/.gemini/config/plugins/ 下，或由 Antigravity Sidecar 拉起，默认使用 ~/.gemini/agy-hakimipara
  const normalizedRoot = CODE_ROOT.replace(/\\/g, '/').toLowerCase();
  const isPluginInstall = normalizedRoot.includes('/.gemini/config/plugins/')
    || Boolean(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.ANTIGRAVITY_SIDECAR_PORT || process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);

  if (isPluginInstall) {
    return path.join(os.homedir(), '.gemini', 'agy-hakimipara');
  }

  // 在源码仓库直跑 node src/bridge.js 且仓库已有 config.json 时兼容本地目录；否则同样使用 ~/.gemini/agy-hakimipara
  if (fs.existsSync(path.join(CODE_ROOT, 'config.json'))) {
    return CODE_ROOT;
  }
  return path.join(os.homedir(), '.gemini', 'agy-hakimipara');
}

/**
 * 解析适合后台无界面子进程（如 MCP stdio 服务、Sidecar 守护桥接等）使用的 Node 运行时与环境变量。
 *
 * 背景（Windows / 桌面端抢焦点问题）：
 * 当本模块在 Antigravity / Electron 桌面宿主内被调用时，`process.execPath` 指向 `Antigravity.exe`（或 `Electron.exe`）。
 * 若直接把 `Antigravity.exe` 写入 `mcp_config.json` 的 `command` 且未附带 `ELECTRON_RUN_AS_NODE=1`，
 * `agy.exe` 拉起 3 个 MCP 服务时会连续启动 3 个完整 Electron GUI 实例，触发主进程 `second-instance`
 * （`win.restore(); win.show(); win.focus(); app.focus({ steal: true })`），导致最小化的主窗口反复跳到最前方。
 *
 * 策略：
 * 1. 若当前 `execPath` 本身就是独立 `node` / `node.exe`（且无 `versions.electron`），直接复用 `execPath`；
 * 2. 若处于 Electron / Antigravity 宿主下，优先从 `PATH` 及常见系统安装目录查找独立 `node` / `node.exe`，从根源彻底脱离桌面主程序；
 * 3. 若用户机器未安装独立 Node.js，则回退使用宿主 `execPath` 并强制注入 `ELECTRON_RUN_AS_NODE: "1"`，确保以纯无头 Node 模式运行而不唤起 GUI。
 */
const _validatedNodeBinaryCache = new Map();

function isNodeVersionStringCompatible(verStr) {
  const parts = String(verStr || '').trim().replace(/^v/i, '').split('.').map(Number);
  const maj = parts[0] || 0;
  const min = parts[1] || 0;
  return maj > 22 || (maj === 22 && min >= 5);
}

function defaultProbeNodeSqliteCapable(candidatePath, statObj) {
  const sig = `${candidatePath}|${Number(statObj?.mtimeMs) || 0}|${Number(statObj?.size) || 0}`;
  if (_validatedNodeBinaryCache.has(sig)) {
    return _validatedNodeBinaryCache.get(sig);
  }
  let ok = false;
  try {
    execFileSync(
      candidatePath,
      ['-e', 'const [maj,min]=process.versions.node.split(".").map(Number);if(!(maj>22||(maj===22&&min>=5)))process.exit(1);require("node:sqlite");'],
      { timeout: 1500, windowsHide: true, stdio: 'ignore' },
    );
    ok = true;
  } catch {
    ok = false;
  }
  _validatedNodeBinaryCache.set(sig, ok);
  return ok;
}

export function resolveNodeRuntimeExecutable({
  execPath = process.execPath,
  versions = process.versions,
  platform = process.platform,
  env = process.env,
  statSyncFn = fs.statSync,
  probeNodeFn = null,
} = {}) {
  const isWin = platform === 'win32';
  const p = isWin ? path.win32 : path.posix;
  const pathDelim = isWin ? ';' : ':';
  const binName = isWin ? 'node.exe' : 'node';

  const rawExec = String(execPath || '').trim();
  const normForBase = isWin ? rawExec.replace(/\//g, '\\') : rawExec;
  const execBase = normForBase ? p.basename(normForBase).toLowerCase() : '';
  const currentNodeCompatible = !versions?.node || isNodeVersionStringCompatible(versions.node);
  const isStandaloneNodeExec = !versions?.electron && currentNodeCompatible && (execBase === 'node' || execBase === 'node.exe');

  if (rawExec && isStandaloneNodeExec) {
    return {
      command: rawExec,
      env: {},
      needsElectronRunAsNode: false,
      isElectronHost: false,
    };
  }

  const rawPathVar = String(env?.PATH ?? env?.Path ?? env?.path ?? '');
  const candidateDirs = rawPathVar
    .split(pathDelim)
    .map((dir) => dir.trim().replace(/^"+|"+$/g, ''))
    .filter((dir) => dir && p.isAbsolute(dir));

  const candidates = candidateDirs.map((dir) => p.join(dir, binName));

  if (isWin) {
    if (env?.NVM_SYMLINK && p.isAbsolute(String(env.NVM_SYMLINK).trim())) {
      candidates.push(p.join(String(env.NVM_SYMLINK).trim(), binName));
    }
    if (env?.VOLTA_HOME && p.isAbsolute(String(env.VOLTA_HOME).trim())) {
      candidates.push(p.join(String(env.VOLTA_HOME).trim(), 'bin', binName));
    }
    if (env?.ProgramFiles && p.isAbsolute(String(env.ProgramFiles).trim())) {
      candidates.push(p.join(String(env.ProgramFiles).trim(), 'nodejs', binName));
    }
    if (env?.['ProgramFiles(x86)'] && p.isAbsolute(String(env['ProgramFiles(x86)']).trim())) {
      candidates.push(p.join(String(env['ProgramFiles(x86)']).trim(), 'nodejs', binName));
    }
    if (env?.LOCALAPPDATA && p.isAbsolute(String(env.LOCALAPPDATA).trim())) {
      candidates.push(p.join(String(env.LOCALAPPDATA).trim(), 'Programs', 'nodejs', binName));
    }
  } else {
    if (env?.VOLTA_HOME && p.isAbsolute(String(env.VOLTA_HOME).trim())) {
      candidates.push(p.join(String(env.VOLTA_HOME).trim(), 'bin', binName));
    }
    candidates.push('/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node');
  }

  const normKey = (fp) => (isWin ? p.normalize(fp).toLowerCase() : p.normalize(fp));
  const selfKey = rawExec ? normKey(normForBase) : '';
  const seen = new Set();
  const checkNodeCompat = typeof probeNodeFn === 'function'
    ? probeNodeFn
    : (statSyncFn === fs.statSync ? defaultProbeNodeSqliteCapable : null);

  for (const cand of candidates) {
    if (!cand) continue;
    const key = normKey(cand);
    if (seen.has(key) || (selfKey && key === selfKey)) continue;
    seen.add(key);
    try {
      const st = statSyncFn(cand);
      if (st && typeof st.isFile === 'function' && st.isFile() && (st.size === undefined || st.size > 0)) {
        if (checkNodeCompat && !checkNodeCompat(cand, st)) {
          continue;
        }
        return {
          command: cand,
          env: {},
          needsElectronRunAsNode: false,
          isElectronHost: Boolean(rawExec || versions?.electron),
        };
      }
    } catch {
      // ignore missing/inaccessible candidate
    }
  }

  if (rawExec) {
    return {
      command: rawExec,
      env: { ELECTRON_RUN_AS_NODE: '1' },
      needsElectronRunAsNode: true,
      isElectronHost: true,
    };
  }

  return {
    command: binName,
    env: {},
    needsElectronRunAsNode: false,
    isElectronHost: Boolean(versions?.electron),
  };
}

// Windows 上的共享冲突通常是短暂的。只重试这些错误，不吞掉不同版本的守卫文件。
const RUNTIME_REPLACE_RETRY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const RUNTIME_REPLACE_RETRY_DELAYS_MS = [20, 50, 100];

function syncRuntimeFileIfChanged(target, content) {
  const expected = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  for (let retry = 0; ; retry += 1) {
    let stagedFile;
    try {
      try {
        // 每次重试重新比对：另一启动入口可能已完成同一份同步。
        if (fs.readFileSync(target).equals(expected)) return;
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      // 先写同目录下的独立临时文件，再原子替换，不直接截断正在被使用的目标。
      stagedFile = `${target}.${process.pid}.${randomUUID()}.tmp`;
      fs.writeFileSync(stagedFile, expected, { flag: 'wx', mode: 0o600 });
      fs.renameSync(stagedFile, target);
      return;
    } catch (err) {
      if (!RUNTIME_REPLACE_RETRY_CODES.has(err?.code) || retry >= RUNTIME_REPLACE_RETRY_DELAYS_MS.length) {
        if (err?.code === 'ENOSPC' && fs.existsSync(target)) return;
        throw err;
      }
    } finally {
      if (stagedFile) {
        try { fs.unlinkSync(stagedFile); } catch { /* 清理失败不覆盖原错误 */ }
      }
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RUNTIME_REPLACE_RETRY_DELAYS_MS[retry]);
  }
}

/**
 * 确保运行时数据目录、默认 config.json、默认角色卡与隔离 cat-workspace 已就绪。
 * 幂等安全：已存在的用户文件绝不覆盖（仅刷新隔离沙箱的 MCP 脚本路径与守卫钩子，确保插件搬迁后仍指向最新代码）。
 */
export function ensureRuntimeInitialized(dataDir = resolveDataDir(), runtimeOpts = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'state'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'audio'), { recursive: true });

  // 1. 初始化 config.json
  const cfgPath = path.join(dataDir, 'config.json');
  const examplePath = path.join(CODE_ROOT, 'config.example.json');
  if (!fs.existsSync(cfgPath) && fs.existsSync(examplePath)) {
    const raw = JSON.parse(fs.readFileSync(examplePath, 'utf8').replace(/^\uFEFF/, ''));
    // 默认端口设为 3120，避免与用户本机可能已有的 3000/3001/3100 服务冲突
    if (!raw.consolePort || raw.consolePort === 3100) {
      raw.consolePort = 3120;
    }
    fs.writeFileSync(cfgPath, `${JSON.stringify(raw, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  // 2. 初始化默认角色卡（仅在目标不存在时复制，保留用户自定义修改）
  const srcRolesDir = path.join(CODE_ROOT, 'roles');
  const dstRolesDir = path.join(dataDir, 'roles');
  fs.mkdirSync(dstRolesDir, { recursive: true });
  if (fs.existsSync(srcRolesDir)) {
    for (const entry of fs.readdirSync(srcRolesDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const dstFile = path.join(dstRolesDir, entry.name);
      if (!fs.existsSync(dstFile)) {
        fs.copyFileSync(path.join(srcRolesDir, entry.name), dstFile);
      }
    }
  }

  // 首次初始化时若未选择角色，默认启用「双子星猫」人格卡（依次回退「星空猫娘」/「小猫」）；默认运行模式设为 reserved2（二代仿真）
  const roleStatePath = path.join(dataDir, 'state', 'current-role.json');
  if (!fs.existsSync(roleStatePath)) {
    const defaultRole = fs.existsSync(path.join(dstRolesDir, '双子星猫.md'))
      ? '双子星猫'
      : (fs.existsSync(path.join(dstRolesDir, '星空猫娘.md'))
        ? '星空猫娘'
        : (fs.existsSync(path.join(dstRolesDir, '小猫.md')) ? '小猫' : ''));
    if (defaultRole) {
      fs.writeFileSync(roleStatePath, `${JSON.stringify({ role: defaultRole, mode: 'active' }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    }
  }
  const modeStatePath = path.join(dataDir, 'state', 'mode.json');
  if (!fs.existsSync(modeStatePath)) {
    fs.writeFileSync(modeStatePath, `${JSON.stringify({ mode: 'reserved2' }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  // 2b. 初始化默认内置形象图 assets/cat-avatar.png（仅在数据目录缺失时同步一份，保留用户自定义替换）
  const srcAvatar = path.join(CODE_ROOT, 'assets', 'cat-avatar.png');
  const dstAssetsDir = path.join(dataDir, 'assets');
  const dstAvatar = path.join(dstAssetsDir, 'cat-avatar.png');
  if (path.resolve(dataDir) !== path.resolve(CODE_ROOT) && fs.existsSync(srcAvatar) && !fs.existsSync(dstAvatar)) {
    try {
      fs.mkdirSync(dstAssetsDir, { recursive: true });
      fs.copyFileSync(srcAvatar, dstAvatar);
    } catch (err) {
      if (err?.code !== 'ENOSPC') throw err;
    }
  }

  // 3. 初始化/同步隔离沙箱工作区 cat-workspace（同步系统协议 AGENTS.md，绝不触碰 roles/ 用户角色卡）
  const dstCatWs = path.join(dataDir, 'cat-workspace');
  const dstPluginDir = path.join(dstCatWs, '.agents', 'plugins', 'qq-cat-runtime');
  fs.mkdirSync(dstPluginDir, { recursive: true });

  const srcAgentsMd = path.join(CODE_ROOT, 'cat-workspace', 'AGENTS.md');
  const dstAgentsMd = path.join(dstCatWs, 'AGENTS.md');
  if (fs.existsSync(srcAgentsMd)) {
    try {
      const presetBackupDir = path.join(dataDir, 'state', 'preset-backups');
      const hasUserAgentsBackup = fs.existsSync(dstAgentsMd)
        && fs.existsSync(presetBackupDir)
        && fs.readdirSync(presetBackupDir).some((name) => name.includes('.AGENTS.md.'));
      if (!hasUserAgentsBackup) {
        const nextText = fs.readFileSync(srcAgentsMd, 'utf8');
        const curText = fs.existsSync(dstAgentsMd) ? fs.readFileSync(dstAgentsMd, 'utf8') : null;
        if (curText === null || (nextText !== curText && isLegacyStockAgentsPrompt(curText))) {
          fs.writeFileSync(dstAgentsMd, nextText, 'utf8');
        }
      }
    } catch (err) {
      if (err?.code !== 'ENOSPC' || !fs.existsSync(dstAgentsMd)) throw err;
    }
  }

  // 同步运行时插件守卫脚本与 MCP 路由（注入当前 CODE_ROOT 与 QQ_CAT_DATA_DIR，支持任意安装位置；磁盘满 ENOSPC 时保留既有文件优雅降级）
  for (const fn of ['plugin.json', 'hooks.json', 'guard-hook.mjs']) {
    const srcFile = path.join(CODE_ROOT, 'cat-workspace', '.agents', 'plugins', 'qq-cat-runtime', fn);
    const dstFile = path.join(dstPluginDir, fn);
    if (fs.existsSync(srcFile)) {
      syncRuntimeFileIfChanged(dstFile, fs.readFileSync(srcFile));
    }
  }

  // 当数据目录就是 CODE_ROOT（仓库源码目录）时保留干净的相对模板，不写本机绝对路径；
  // 当数据目录位于外部（如 ~/.gemini/agy-hakimipara）时写入精确的运行时路由与环境变量。
  if (path.resolve(dataDir) !== path.resolve(CODE_ROOT)) {
    const nodeRuntime = resolveNodeRuntimeExecutable(runtimeOpts);
    const mcpEnv = {
      QQ_CAT_DATA_DIR: dataDir,
      ...nodeRuntime.env,
    };
    const mcpConfig = {
      mcpServers: {
        onebot: {
          command: nodeRuntime.command,
          args: [path.join(CODE_ROOT, 'src', 'mcp-onebot-safe.js')],
          env: { ...mcpEnv },
        },
        'onebot-host': {
          command: nodeRuntime.command,
          args: [path.join(CODE_ROOT, 'src', 'mcp-host-server.js')],
          env: { ...mcpEnv },
        },
        'web-search-safe': {
          command: nodeRuntime.command,
          args: [path.join(CODE_ROOT, 'src', 'mcp-web-search-safe.js')],
          env: { ...mcpEnv },
        },
      },
    };
    const dstMcpCfg = path.join(dstPluginDir, 'mcp_config.json');
    syncRuntimeFileIfChanged(dstMcpCfg, `${JSON.stringify(mcpConfig, null, 2)}\n`);
  }

  return {
    codeRoot: CODE_ROOT,
    dataDir,
    configPath: cfgPath,
    stateDir: path.join(dataDir, 'state'),
    rolesDir: dstRolesDir,
    catWorkspaceDir: dstCatWs,
  };
}
