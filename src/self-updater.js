/**
 * 插件在线检查更新与无损热更新引擎 (src/self-updater.js)
 *
 * 设计特性：
 * 1. 双通道检查更新：优先请求 GitHub Commits API 获取最新 SHA、提交说明与版本号；若遇 API 限流自动回退 `git ls-remote`；
 * 2. 双模式拉取更新：优先 `git clone --depth 1` 快速拉取；若用户机器未装 Git，自动下载 GitHub 官方 tarball 并用系统内置 `tar` 解压；
 * 3. 零数据丢失与防满盘保护：仅更新插件代码目录（~/.gemini/config/plugins/agy-hakimipara），绝不触碰用户独立数据目录；
 *    更新前校验磁盘剩余空间 >= 150MB，暂存区通过完整性校验后才覆盖写入，若在存在未提交改动的开发仓库中直跑则主动拦截保护。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { CODE_ROOT } from './runtime-paths.js';
import { applySystemProxyToEnv, proxyAwareFetch } from './system-proxy.js';

export const DEFAULT_GITHUB_REPO = 'LeisureLake/agy-hakimipara';
export const DEFAULT_BRANCH = 'main';
export const DEFAULT_BETA_BRANCH = 'beta';
export const UPDATE_CHANNELS = ['stable', 'beta'];
export const INSTALL_META_FILE = '.install-meta.json';
export const SELF_UPDATE_LOCK_FILE = '.self-update.lock';
const SELF_UPDATE_LOCK_STALE_MS = 5 * 60_000;

function isPidAliveBestEffort(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function acquireSelfUpdateLock(dstDir, meta = {}) {
  if (!dstDir) return '';
  const lockPath = path.join(dstDir, SELF_UPDATE_LOCK_FILE);
  try {
    if (fs.existsSync(lockPath)) {
      try {
        const prev = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        const ageMs = Date.now() - Number(prev?.startedAt || 0);
        if (ageMs < SELF_UPDATE_LOCK_STALE_MS && prev?.pid && prev.pid !== process.pid && isPidAliveBestEffort(prev.pid)) {
          throw new Error(`检测到另一进程 (PID ${prev.pid}) 正在执行热更新，请稍后再试。`);
        }
      } catch (e) {
        if (/正在执行热更新/.test(String(e?.message || ''))) throw e;
      }
    }
    const payload = {
      pid: process.pid,
      startedAt: Date.now(),
      version: String(meta?.version || ''),
      commitSha: String(meta?.commitSha || ''),
    };
    fs.writeFileSync(lockPath, `${JSON.stringify(payload)}\n`, 'utf8');
    return lockPath;
  } catch (e) {
    if (/正在执行热更新/.test(String(e?.message || ''))) throw e;
    return '';
  }
}

export function releaseSelfUpdateLock(dstDir) {
  if (!dstDir) return;
  const lockPath = path.join(dstDir, SELF_UPDATE_LOCK_FILE);
  try {
    if (fs.existsSync(lockPath)) {
      const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (cur?.pid && Number(cur.pid) !== process.pid) return;
    }
  } catch {}
  try { fs.rmSync(lockPath, { force: true }); } catch {}
}

/** 校验合法且安全的 Git 分支名（拦截命令选项注入、路径穿越与空控制符） */
export function isSafeGitBranchName(branch = '') {
  const s = String(branch ?? '').trim();
  if (!s || s.length > 80) return false;
  if (!/^[A-Za-z0-9._/-]+$/.test(s)) return false;
  if (s.startsWith('-') || s.startsWith('/') || s.startsWith('.')) return false;
  if (s.endsWith('/') || s.endsWith('.') || s.endsWith('.lock')) return false;
  if (s.includes('..') || s.includes('//')) return false;
  return true;
}

/** 归一化更新通道标识（仅允许 'stable' | 'beta'） */
export function normalizeUpdateChannel(raw = '', fallback = 'stable') {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'beta') return 'beta';
  if (s === 'stable') return 'stable';
  return fallback === 'beta' ? 'beta' : 'stable';
}

/** 根据显式通道、分支名或预发布版本号推断所属通道 */
export function inferUpdateChannel({ channel = '', branch = '', version = '', betaBranch = DEFAULT_BETA_BRANCH } = {}) {
  const rawCh = String(channel ?? '').trim().toLowerCase();
  if (rawCh === 'beta' || rawCh === 'stable') return rawCh;
  const b = String(branch ?? '').trim().toLowerCase();
  const betaB = String(betaBranch || DEFAULT_BETA_BRANCH).trim().toLowerCase();
  if (b) {
    if (b === betaB || /^beta(?:$|[-/_])/i.test(b)) return 'beta';
    if (b === 'main' || b === 'master') return 'stable';
  }
  if (/-(?:beta|alpha|rc|preview|canary|next)(?:$|[.-])/i.test(String(version ?? '').trim())) {
    return 'beta';
  }
  return 'stable';
}

/** 归一化 config.updater 配置（兼容旧版仅配 branch='beta' 的写法） */
export function normalizeUpdaterConfig(raw = {}) {
  const obj = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const rawChannel = String(obj.channel ?? '').trim().toLowerCase();
  const rawBranch = String(obj.branch ?? '').trim();
  const rawBetaBranch = String(obj.betaBranch ?? '').trim();
  const cleanRepo = String(obj.repo ?? '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  const repo = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleanRepo) ? cleanRepo : '';

  let channel = 'stable';
  let branch = isSafeGitBranchName(rawBranch) ? rawBranch : DEFAULT_BRANCH;
  let betaBranch = isSafeGitBranchName(rawBetaBranch) ? rawBetaBranch : DEFAULT_BETA_BRANCH;

  if (typeof obj.betaEnabled === 'boolean') {
    channel = obj.betaEnabled ? 'beta' : 'stable';
    if (rawBranch && /^beta(?:$|[-/_])/i.test(rawBranch) && isSafeGitBranchName(rawBranch)) {
      if (!rawBetaBranch) betaBranch = rawBranch;
      branch = DEFAULT_BRANCH;
    }
  } else if (rawChannel === 'beta' || rawChannel === 'stable') {
    channel = rawChannel;
  } else if (rawBranch && /^beta(?:$|[-/_])/i.test(rawBranch) && isSafeGitBranchName(rawBranch)) {
    channel = 'beta';
    betaBranch = rawBranch;
    branch = DEFAULT_BRANCH;
  }

  return {
    betaEnabled: channel === 'beta',
    channel,
    branch,
    betaBranch,
    repo,
    notifyOwnerQQ: obj.notifyOwnerQQ === true,
  };
}

/** 解析本次检查或升级的目标通道与 Git 分支 */
export function resolveUpdaterTarget(updaterCfg = {}, overrides = {}) {
  const norm = normalizeUpdaterConfig(updaterCfg);
  const ov = (overrides && typeof overrides === 'object') ? overrides : {};
  const ovChannel = typeof ov.betaEnabled === 'boolean'
    ? (ov.betaEnabled ? 'beta' : 'stable')
    : String(ov.channel ?? '').trim().toLowerCase();
  const ovBranch = String(ov.branch ?? '').trim();
  const repo = String(ov.repo || norm.repo || '').trim();

  if (ovBranch && isSafeGitBranchName(ovBranch)) {
    const channel = (ovChannel === 'beta' || ovChannel === 'stable')
      ? ovChannel
      : inferUpdateChannel({ branch: ovBranch, betaBranch: norm.betaBranch });
    return { betaEnabled: channel === 'beta', channel, branch: ovBranch, betaBranch: norm.betaBranch, repo };
  }
  const channel = (ovChannel === 'beta' || ovChannel === 'stable') ? ovChannel : norm.channel;
  const branch = channel === 'beta' ? norm.betaBranch : norm.branch;
  return { betaEnabled: channel === 'beta', channel, branch, betaBranch: norm.betaBranch, repo };
}

/** 将 2.0.0 规范化展示为清爽的 2.0（保留非零修订号如 2.0.1 与预发布后缀如 3.3.0-beta.1） */
export function formatDisplayVersion(ver = '2.0.0') {
  const clean = String(ver || '2.0.0').trim().replace(/^v/i, '').split('+')[0];
  if (!clean) return '2.0';
  if (clean.includes('-')) return clean;
  const parts = clean.split('.');
  if (parts.length === 3 && parts[2] === '0') {
    return `${parts[0]}.${parts[1]}`;
  }
  return clean || '2.0';
}

function parseSemverParts(raw = '0.0.0') {
  const noBuild = String(raw || '0').trim().replace(/^v/i, '').split('+')[0];
  const dashIdx = noBuild.indexOf('-');
  const coreStr = dashIdx >= 0 ? noBuild.slice(0, dashIdx) : noBuild;
  const preStr = dashIdx >= 0 ? noBuild.slice(dashIdx + 1).trim() : '';
  const nums = coreStr.split('.').map((n) => {
    const parsed = parseInt(n, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  });
  const pre = preStr ? preStr.split('.').filter(Boolean) : [];
  return { nums, pre };
}

/** 按 SemVer 2.0.0 比较两个版本号（支持 -beta.N / -rc.N 预发布优先级：3.3.0 > 3.3.0-beta.2 > 3.3.0-beta.1 > 3.2.0） */
export function compareVersions(a = '2.0.0', b = '2.0.0') {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  const len = Math.max(pa.nums.length, pb.nums.length, 3);
  for (let i = 0; i < len; i += 1) {
    const va = pa.nums[i] || 0;
    const vb = pb.nums[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  const hasPreA = pa.pre.length > 0;
  const hasPreB = pb.pre.length > 0;
  if (!hasPreA && !hasPreB) return 0;
  if (!hasPreA && hasPreB) return 1;
  if (hasPreA && !hasPreB) return -1;
  const preLen = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < preLen; i += 1) {
    const idA = pa.pre[i];
    const idB = pb.pre[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;
    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) {
      const na = Number(idA);
      const nb = Number(idB);
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (numA !== numB) {
      return numA ? -1 : 1;
    } else {
      return idA > idB ? 1 : -1;
    }
  }
  return 0;
}

const ITEMS_TO_SYNC = [
  'mcp_config.json',
  'hooks.json',
  'LICENSE',
  'NOTICE.md',
  'README.md',
  'RULES.md',
  'SECURITY.md',
  'config.example.json',
  'assets',
  'cat-workspace',
  'desktop',
  'hooks',
  'market-catalog',
  'public',
  'roles',
  'scripts',
  'sidecars',
  'skills',
  'src',
  // 将触发指纹变更的清单文件放在最后写入，避免外部巡检在代码同步半途中误判版本变更并强杀桥接（Issue #85）
  'package.json',
  'plugin.json',
];

const REQUIRED_VERIFY_FILES = [
  ['src', 'bridge.js'],
  ['src', 'self-updater.js'],
  ['src', 'bili-client.js'],
  ['src', 'bili-qr.js'],
  ['src', 'shared-memory.js'],
  ['src', 'bm25-search.js'],
  ['src', 'qq-card-parser.js'],
  ['src', 'generic-adapter.js'],
  ['src', 'group-enhancements.js'],
  ['src', 'bot-permissions.js'],
  ['src', 'silence-judge.js'],
  ['src', 'memory-sqlite.js'],
  ['src', 'codex-imagegen.js'],
  ['src', 'mcp-onebot-safe.js'],
  ['src', 'mcp-console-app.js'],
  ['desktop', 'main.mjs'],
  ['sidecars', 'cat_studio', 'main.mjs'],
  ['sidecars', 'pet', 'main.mjs'],
  ['public', 'console.html'],
  ['public', 'views', 'core.js'],
  ['public', 'views', 'router.js'],
  ['public', 'views', 'memory.js'],
  ['public', 'views', 'liquid-glass.js'],
];

/** 从 package.json 或显式配置解析 owner/repo */
export function resolveRepoSlug(codeRoot = CODE_ROOT, explicitRepo = '') {
  const cleanExplicit = String(explicitRepo || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleanExplicit)) return cleanExplicit;

  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(codeRoot, 'package.json'), 'utf8'));
    const rawUrl = typeof pkg?.repository === 'string' ? pkg.repository : String(pkg?.repository?.url || pkg?.homepage || '');
    const m = rawUrl.match(/github\.com[/:]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git|\/|$)/i);
    if (m && m[1]) return m[1];
  } catch {}
  return DEFAULT_GITHUB_REPO;
}

/** 读取某个源码仓库的当前 Git HEAD 元数据（用于 install-local 写入指纹或开发态检测） */
export function readGitHeadMeta(repoDir) {
  try {
    if (!fs.existsSync(path.join(repoDir, '.git'))) return null;
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();
    const info = execFileSync('git', ['log', '-1', '--format=%cI%n%s'], { cwd: repoDir, encoding: 'utf8', timeout: 5000, windowsHide: true }).trim().split(/\r?\n/);
    let branch = '';
    try {
      const rawBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir, encoding: 'utf8', timeout: 3000, windowsHide: true }).trim();
      if (rawBranch && rawBranch !== 'HEAD') branch = rawBranch;
    } catch {}
    return {
      commitSha: sha,
      commitDate: info[0] || '',
      commitMessage: info[1] || '',
      branch,
    };
  } catch {
    return null;
  }
}

/** 获取插件目标安装目录（~/.gemini/config/plugins/agy-hakimipara） */
export function getInstalledPluginDir() {
  const pluginsRoot = process.env.ANTIGRAVITY_CONFIG_DIR
    ? path.join(path.resolve(process.env.ANTIGRAVITY_CONFIG_DIR), 'plugins')
    : path.join(os.homedir(), '.gemini', 'config', 'plugins');
  return path.join(pluginsRoot, 'agy-hakimipara');
}

const LOCAL_VER_CACHE_TTL_MS = 60_000;
const localVersionInfoCache = new Map();

/** 清空本地版本信息缓存（供更新完成后或测试强制刷新） */
export function clearLocalVersionInfoCache(codeRoot = '') {
  if (!codeRoot) {
    localVersionInfoCache.clear();
    return;
  }
  localVersionInfoCache.delete(path.resolve(codeRoot));
}

/** 读取本地已安装插件的版本与 Commit 状态（带 60s 内存缓存避免状态轮询高频阻塞） */
export function getLocalVersionInfo(codeRoot = CODE_ROOT, { force = false } = {}) {
  const rootKey = path.resolve(codeRoot || CODE_ROOT);
  const nowMs = Date.now();
  if (!force) {
    const cached = localVersionInfoCache.get(rootKey);
    if (cached && nowMs - cached.at < LOCAL_VER_CACHE_TTL_MS) {
      return { ...cached.value };
    }
  }

  let version = '2.0.0';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootKey, 'package.json'), 'utf8'));
    if (pkg?.version) version = String(pkg.version);
  } catch {}

  const repo = resolveRepoSlug(rootKey);
  const metaPath = path.join(rootKey, INSTALL_META_FILE);
  let result = null;
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      const ver = String(meta.version || version);
      const metaBranch = String(meta.branch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
      const metaChannel = inferUpdateChannel({ channel: meta.channel, branch: metaBranch, version: ver });
      result = {
        version: ver,
        displayVersion: formatDisplayVersion(ver),
        channel: metaChannel,
        branch: metaBranch,
        commitSha: String(meta.commitSha || '').trim(),
        shortSha: String(meta.commitSha || '').trim().slice(0, 7),
        commitDate: String(meta.commitDate || ''),
        commitMessage: String(meta.commitMessage || ''),
        installedAt: String(meta.installedAt || ''),
        repo: String(meta.repo || repo),
        isGitRepo: fs.existsSync(path.join(rootKey, '.git')),
      };
    } catch {}
  }

  if (!result) {
    const gitMeta = readGitHeadMeta(rootKey);
    if (gitMeta?.commitSha) {
      const gitBranch = String(gitMeta.branch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
      result = {
        version,
        displayVersion: formatDisplayVersion(version),
        channel: inferUpdateChannel({ branch: gitBranch, version }),
        branch: gitBranch,
        commitSha: gitMeta.commitSha,
        shortSha: gitMeta.commitSha.slice(0, 7),
        commitDate: gitMeta.commitDate,
        commitMessage: gitMeta.commitMessage,
        installedAt: '',
        repo,
        isGitRepo: true,
      };
    }
  }

  if (!result) {
    result = {
      version,
      displayVersion: formatDisplayVersion(version),
      channel: inferUpdateChannel({ version }),
      branch: DEFAULT_BRANCH,
      commitSha: '',
      shortSha: '',
      commitDate: '',
      commitMessage: '',
      installedAt: '',
      repo,
      isGitRepo: false,
    };
  }

  localVersionInfoCache.set(rootKey, { at: nowMs, value: result });
  if (localVersionInfoCache.size > 16) {
    const oldest = localVersionInfoCache.keys().next().value;
    if (oldest) localVersionInfoCache.delete(oldest);
  }
  return { ...result };
}

/** 查询远端最新 Commit 与版本号 */
export async function fetchRemoteLatestInfo({
  repo = DEFAULT_GITHUB_REPO,
  branch = DEFAULT_BRANCH,
  fetchImpl = proxyAwareFetch,
  timeoutMs = 12_000,
} = {}) {
  if (!isSafeGitBranchName(branch)) {
    throw new Error(`非法的更新分支名称：${branch}`);
  }
  const slug = resolveRepoSlug(CODE_ROOT, repo);
  const headers = {
    'User-Agent': 'agy-hakimipara-updater',
    Accept: 'application/vnd.github+json',
  };

  let commitSha = '';
  let commitDate = '';
  let commitMessage = '';
  let remoteVersion = '';
  let branchNotFound = false;

  // 通道 1：GitHub REST API 获取最新 Commit SHA（随后再按不可变 SHA 拉取 package.json，绕开分支 CDN 缓存）
  try {
    const commitRes = await fetchImpl(`https://api.github.com/repos/${slug}/commits/${encodeURIComponent(branch)}`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (commitRes && commitRes.ok) {
      const cJson = await commitRes.json();
      commitSha = String(cJson?.sha || '').trim();
      commitDate = String(cJson?.commit?.committer?.date || cJson?.commit?.author?.date || '');
      commitMessage = String(cJson?.commit?.message || '').split(/\r?\n/)[0].trim();
    } else if (commitRes && (commitRes.status === 404 || commitRes.status === 422)) {
      branchNotFound = true;
    }
  } catch {}

  // 通道 2：若 GitHub REST API 触发匿名 IP 限流 (403)，通过免限流的 Commits Atom Feed 获取最新 SHA、标题与时间（无需本机安装 git）
  if (!commitSha && !branchNotFound) {
    try {
      const atomRes = await fetchImpl(`https://github.com/${slug}/commits/${encodeURIComponent(branch)}.atom`, {
        headers: { 'User-Agent': 'agy-hakimipara-updater' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (atomRes && atomRes.ok) {
        const xml = await atomRes.text();
        const entryMatch = xml.match(/<entry>([\s\S]*?)<\/entry>/i);
        if (entryMatch) {
          const entry = entryMatch[1];
          const shaMatch = entry.match(/Commit\/([0-9a-f]{40})/i);
          const titleMatch = entry.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
          const updatedMatch = entry.match(/<updated>([^<]+)<\/updated>/i);
          if (shaMatch) commitSha = shaMatch[1].toLowerCase();
          if (titleMatch && !commitMessage) {
            commitMessage = titleMatch[1]
              .replace(/&amp;/g, '&')
              .replace(/&lt;/g, '<')
              .replace(/&gt;/g, '>')
              .replace(/&quot;/g, '"')
              .replace(/&#39;/g, "'")
              .trim();
          }
          if (updatedMatch && !commitDate) commitDate = updatedMatch[1].trim();
        }
      } else if (atomRes && atomRes.status === 404) {
        branchNotFound = true;
      }
    } catch {}
  }

  // 通道 3：异步非阻塞调用 git ls-remote 兜底（仅在默认网络模式下启用，避免离线单测发起外部连接）
  if (!commitSha && !branchNotFound && fetchImpl === proxyAwareFetch) {
    const r = await runCommandAsync('git', ['ls-remote', `https://github.com/${slug}.git`, `refs/heads/${branch}`], {
      timeoutMs,
    });
    if (r.status === 0) {
      const m = String(r.stdout || '').trim().match(/^([0-9a-f]{40})\s+/i);
      if (m) commitSha = m[1].toLowerCase();
      else branchNotFound = true;
    }
  }

  if (!commitSha) {
    if (branchNotFound) {
      const notFoundErr = new Error(`远端仓库 ${slug} 暂未发布分支「${branch}」`);
      notFoundErr.code = 'BRANCH_NOT_FOUND';
      notFoundErr.branch = branch;
      throw notFoundErr;
    }
    throw new Error(`无法连接 GitHub 获取最新版本信息（仓库 ${slug}），请检查网络或代理设置`);
  }

  // 用不可变 commitSha 拉取 package.json，避免 raw.githubusercontent.com 分支路径命中 5 分钟 CDN 旧缓存；仅失败时回退分支路径
  for (const ref of [commitSha, branch]) {
    try {
      const pkgRes = await fetchImpl(`https://raw.githubusercontent.com/${slug}/${encodeURIComponent(ref)}/package.json`, {
        headers: { 'User-Agent': 'agy-hakimipara-updater', 'Cache-Control': 'no-cache' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (pkgRes && pkgRes.ok) {
        const pJson = await pkgRes.json();
        if (pJson?.version) {
          remoteVersion = String(pJson.version);
          break;
        }
      }
    } catch {}
  }

  // raw.githubusercontent.com 不通时回退到同源 GitHub Contents API（与上方 commits API 同域，避免跨域名代理阻断导致版本号丢失）
  if (!remoteVersion) {
    for (const ref of [commitSha, branch]) {
      try {
        const apiPkgRes = await fetchImpl(
          `https://api.github.com/repos/${slug}/contents/package.json?ref=${encodeURIComponent(ref)}`,
          {
            headers: {
              Accept: 'application/vnd.github+json',
              'User-Agent': 'agy-hakimipara-updater',
            },
            signal: AbortSignal.timeout(timeoutMs),
          }
        );
        if (apiPkgRes && apiPkgRes.ok) {
          const apiJson = await apiPkgRes.json();
          const b64 = String(apiJson?.content || '').replace(/\s+/g, '');
          if (b64) {
            const pJson = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
            if (pJson?.version) {
              remoteVersion = String(pJson.version);
              break;
            }
          }
        }
      } catch {}
    }
  }

  return {
    repo: slug,
    branch,
    version: remoteVersion || '',
    commitSha,
    shortSha: commitSha.slice(0, 7),
    commitDate,
    commitMessage,
  };
}

/** 在线检查是否有可用更新（支持 stable 正式版与 beta 尝鲜版双通道及跨通道回退识别） */
export async function checkPluginUpdate({
  codeRoot = CODE_ROOT,
  repo = '',
  branch = '',
  channel = '',
  betaBranch = DEFAULT_BETA_BRANCH,
  fetchImpl = proxyAwareFetch,
} = {}) {
  const local = getLocalVersionInfo(codeRoot);
  const safeBetaBranch = isSafeGitBranchName(betaBranch) ? String(betaBranch).trim() : DEFAULT_BETA_BRANCH;
  const explicitBranch = String(branch || '').trim();
  const effectiveChannel = channel
    ? normalizeUpdateChannel(channel, 'stable')
    : (explicitBranch ? inferUpdateChannel({ branch: explicitBranch, betaBranch: safeBetaBranch }) : 'stable');
  const effectiveBranch = explicitBranch || (effectiveChannel === 'beta' ? safeBetaBranch : DEFAULT_BRANCH);

  let remote;
  try {
    remote = await fetchRemoteLatestInfo({
      repo: repo || local.repo,
      branch: effectiveBranch,
      fetchImpl,
    });
  } catch (err) {
    if (err?.code === 'BRANCH_NOT_FOUND' && effectiveChannel === 'beta') {
      const slug = resolveRepoSlug(codeRoot, repo || local.repo);
      return {
        ok: true,
        channel: 'beta',
        branch: effectiveBranch,
        branchExists: false,
        hasUpdate: false,
        versionBump: false,
        aheadOfRemote: false,
        channelSwitch: false,
        canSwitchToStable: local.channel === 'beta',
        checkedAt: new Date().toISOString(),
        local,
        remote: {
          repo: slug,
          branch: effectiveBranch,
          channel: 'beta',
          branchExists: false,
          version: '',
          displayVersion: '',
          commitSha: '',
          shortSha: '',
          commitDate: '',
          commitMessage: '',
        },
      };
    }
    throw err;
  }

  const localChannel = local.channel || inferUpdateChannel({ branch: local.branch, version: local.version, betaBranch: safeBetaBranch });
  const sameSha = Boolean(local.commitSha) && local.commitSha.toLowerCase() === remote.commitSha.toLowerCase();
  const effectiveRemoteVer = sameSha ? local.version : (remote.version || '');
  const verCmp = (sameSha || !effectiveRemoteVer) ? 0 : compareVersions(effectiveRemoteVer, local.version);
  const localTs = local.commitDate ? Date.parse(local.commitDate) : NaN;
  const remoteTs = remote.commitDate ? Date.parse(remote.commitDate) : NaN;
  const channelSwitch = Boolean(local.commitSha) && !sameSha && localChannel !== effectiveChannel;
  const canSwitchToStable = Boolean(channelSwitch && effectiveChannel === 'stable' && localChannel === 'beta');

  let aheadOfRemote = false;
  let hasUpdate = false;
  if (sameSha) {
    aheadOfRemote = false;
    hasUpdate = false;
  } else if (verCmp > 0) {
    hasUpdate = true;
  } else if (canSwitchToStable && verCmp <= 0) {
    // 本机处于 Beta 测试版且远端正式版尚未追平版本号：不弹自动新版本横幅，但允许在弹窗一键切回正式版
    aheadOfRemote = true;
    hasUpdate = false;
  } else if (verCmp < 0) {
    aheadOfRemote = true;
  } else {
    aheadOfRemote = Number.isFinite(localTs) && Number.isFinite(remoteTs) && localTs > remoteTs;
    hasUpdate = !local.commitSha ? false : !aheadOfRemote;
  }

  return {
    ok: true,
    channel: effectiveChannel,
    branch: effectiveBranch,
    branchExists: true,
    hasUpdate,
    versionBump: verCmp > 0,
    aheadOfRemote,
    channelSwitch,
    canSwitchToStable,
    checkedAt: new Date().toISOString(),
    local,
    remote: {
      ...remote,
      channel: effectiveChannel,
      branchExists: true,
      version: effectiveRemoteVer,
      displayVersion: effectiveRemoteVer ? formatDisplayVersion(effectiveRemoteVer) : '',
      commitMessage: remote.commitMessage || (sameSha ? local.commitMessage : ''),
      commitDate: remote.commitDate || (sameSha ? local.commitDate : ''),
    },
  };
}

function assertSufficientDiskSpace(targetDir, minFreeMb = 150) {
  if (typeof fs.statfsSync !== 'function') return;
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    const st = fs.statfsSync(targetDir);
    const freeBytes = Number(st.bavail) * Number(st.bsize);
    if (Number.isFinite(freeBytes) && freeBytes > 0 && freeBytes < minFreeMb * 1024 * 1024) {
      throw new Error(`目标磁盘可用空间不足 ${minFreeMb}MB（当前仅剩 ${(freeBytes / 1024 / 1024).toFixed(1)}MB），已中止在线更新`);
    }
  } catch (err) {
    if (String(err?.message || '').includes('可用空间不足')) throw err;
  }
}

function verifyStagingIntegrity(stagingDir) {
  for (const segs of REQUIRED_VERIFY_FILES) {
    const f = path.join(stagingDir, ...segs);
    // 兼容远端早期分支或离线模拟更新测试目录尚无新增模块时的回退校验：核心至少 bridge.js / console.html 必须非空
    if (segs[1] === 'views') continue;
    if (segs[0] === 'desktop' || (segs[0] === 'sidecars' && segs[1] === 'pet')) continue;
    if (['self-updater.js', 'bili-client.js', 'bili-qr.js', 'shared-memory.js', 'bm25-search.js', 'qq-card-parser.js', 'generic-adapter.js', 'group-enhancements.js', 'bot-permissions.js', 'silence-judge.js', 'memory-sqlite.js'].includes(segs[1])) continue;
    if (!fs.existsSync(f) || fs.statSync(f).size === 0) {
      throw new Error(`下载的更新包不完整：缺失或空文件 ${segs.join('/')}`);
    }
  }
}

export function sameDependencies(oldPkgPath, newPkgPath) {
  try {
    const a = JSON.parse(fs.readFileSync(oldPkgPath, 'utf8'))?.dependencies || {};
    const b = JSON.parse(fs.readFileSync(newPkgPath, 'utf8'))?.dependencies || {};
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * 按 POSIX.1-2001 标准在字节级解析 PAX 扩展头（避免中文/Emoji 多字节字符按字符数切片错位）
 */
function parsePaxHeaderRecords(buf) {
  const out = {};
  let pos = 0;
  while (pos < buf.length) {
    const sp = buf.indexOf(0x20, pos);
    if (sp <= pos) break;
    const lenStr = buf.subarray(pos, sp).toString('ascii').trim();
    const recLen = parseInt(lenStr, 10);
    if (!Number.isInteger(recLen) || recLen <= (sp - pos + 1) || pos + recLen > buf.length) {
      break;
    }
    let recEnd = pos + recLen;
    if (buf[recEnd - 1] === 0x0a) recEnd -= 1;
    const kvStr = buf.subarray(sp + 1, recEnd).toString('utf8');
    const eq = kvStr.indexOf('=');
    if (eq > 0) {
      out[kvStr.slice(0, eq)] = kvStr.slice(eq + 1);
    }
    pos += recLen;
  }
  return out;
}

function readTarString(block, start, length) {
  const slice = block.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return (nul >= 0 ? slice.subarray(0, nul) : slice).toString('utf8');
}

function readTarOctalOrBinarySize(block, start, length) {
  const first = block[start];
  if ((first & 0x80) !== 0) {
    let val = 0n;
    for (let i = start + 1; i < start + length; i += 1) {
      val = (val << 8n) | BigInt(block[i]);
    }
    return Number(val);
  }
  const s = readTarString(block, start, length).trim();
  if (!s) return 0;
  const parsed = parseInt(s, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

/**
 * 纯 Node.js 原生 UTF-8 `.tar.gz` 解包器（零外部 `tar.exe` 依赖）。
 * 彻底根除简体中文 Windows 自带 `System32\tar.exe`（bsdtar）在默认 GBK 代码页下解压含 Emoji / 特殊标点文件名
 * 报 `Invalid empty pathname: Unknown error` 导致在线更新中断的系统级缺陷！
 */
export function extractTarGzBufferSync(gzBuf, destDir, { stripComponents = 1 } = {}) {
  const tarBuf = zlib.gunzipSync(gzBuf, { maxOutputLength: 256 * 1024 * 1024 });
  const rootResolved = path.resolve(destDir);
  fs.mkdirSync(rootResolved, { recursive: true });

  let offset = 0;
  let globalPax = {};
  let nextPax = null;
  let nextGnuLongPath = '';
  let extractedFiles = 0;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    offset += 512;

    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) continue;

    const typeByte = header[156];
    const typeFlag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    let size = readTarOctalOrBinarySize(header, 124, 12);
    if (nextPax && nextPax.size !== undefined) {
      const paxSize = parseInt(String(nextPax.size).trim(), 10);
      if (Number.isFinite(paxSize) && paxSize >= 0) size = paxSize;
    }

    const dataStart = offset;
    const dataEnd = Math.min(tarBuf.length, dataStart + size);
    const body = tarBuf.subarray(dataStart, dataEnd);
    const paddedBytes = Math.ceil(size / 512) * 512;
    offset += paddedBytes;

    // POSIX PAX 扩展头（GitHub codeload 用 'g' 存 commit SHA，用 'x' 存 UTF-8 中文/Emoji 长路径）
    if (typeFlag === 'g') {
      globalPax = { ...globalPax, ...parsePaxHeaderRecords(body) };
      continue;
    }
    if (typeFlag === 'x') {
      nextPax = parsePaxHeaderRecords(body);
      continue;
    }
    if (typeFlag === 'L') {
      const nul = body.indexOf(0);
      nextGnuLongPath = (nul >= 0 ? body.subarray(0, nul) : body).toString('utf8');
      continue;
    }

    const ustarName = readTarString(header, 0, 100);
    const magic = readTarString(header, 257, 6);
    const ustarPrefix = magic.startsWith('ustar') ? readTarString(header, 345, 155) : '';
    const baseEntryPath = ustarPrefix ? `${ustarPrefix}/${ustarName}` : ustarName;

    const rawPath = (nextPax && nextPax.path)
      || nextGnuLongPath
      || globalPax.path
      || baseEntryPath;

    nextPax = null;
    nextGnuLongPath = '';

    const normalized = String(rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized) continue;
    const rawSegs = normalized.split('/').filter(Boolean);
    if (rawSegs.length <= stripComponents) continue;
    const relSegs = rawSegs.slice(stripComponents);
    if (relSegs.some((seg) => seg === '.' || seg === '..' || /[\u0000-\u001f]/.test(seg))) {
      throw new Error(`更新包内包含不安全路径段: ${normalized}`);
    }

    const targetPath = path.resolve(rootResolved, ...relSegs);
    const relCheck = path.relative(rootResolved, targetPath);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new Error(`拒绝越界解包路径: ${normalized}`);
    }

    if (typeFlag === '5') {
      fs.mkdirSync(targetPath, { recursive: true });
    } else if (typeFlag === '0' || typeFlag === '\0' || typeFlag === '7') {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, body);
      extractedFiles += 1;
    }
  }

  return { extractedFiles };
}

function isReparsePathSegmentSync(curPath, expectedRealPath = null) {
  let st = null;
  try {
    st = fs.lstatSync(curPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, blocked: false };
    return { exists: true, blocked: true, reason: 'lstat_error' };
  }
  if (st.isSymbolicLink()) {
    return { exists: true, blocked: true, reason: 'symlink_or_junction' };
  }
  if (process.platform === 'win32') {
    try {
      const actualReal = path.resolve(fs.realpathSync.native(curPath)).toLowerCase();
      const expected = path.resolve(expectedRealPath || curPath).toLowerCase();
      if (actualReal !== expected) {
        return { exists: true, blocked: true, reason: 'reparse_point' };
      }
    } catch {
      // lstat 成功但 realpath 失败：悬空 junction / 无效重解析点，禁止穿越写入
      return { exists: true, blocked: true, reason: 'dangling_reparse_point' };
    }
  }
  return { exists: true, blocked: false };
}

export function findReparsePointInPath(rootDir, targetPath) {
  const absRoot = path.resolve(rootDir);
  const absTarget = path.resolve(targetPath);
  const rel = path.relative(absRoot, absTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { blocked: true, path: absTarget, reason: 'outside_root' };
  }
  let rootReal = absRoot;
  if (process.platform === 'win32') {
    try {
      const rootCheck = isReparsePathSegmentSync(absRoot);
      if (rootCheck.exists) {
        const rootLstat = fs.lstatSync(absRoot);
        if (rootLstat.isSymbolicLink()) {
          return { blocked: true, path: absRoot, reason: 'root_symlink_or_junction' };
        }
        rootReal = path.resolve(fs.realpathSync.native(absRoot));
      }
    } catch {
      return { blocked: true, path: absRoot, reason: 'root_reparse_error' };
    }
  }
  const segments = rel ? rel.split(/[\\/]+/).filter(Boolean) : [];
  let cur = absRoot;
  let expectedReal = rootReal;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    expectedReal = path.join(expectedReal, seg);
    const check = isReparsePathSegmentSync(cur, expectedReal);
    if (!check.exists) break;
    if (check.blocked) {
      return { blocked: true, path: cur, reason: check.reason };
    }
  }
  return null;
}

/**
 * 纯 JS 递归文件/目录复制器（基于内容比对跳写 + 临时文件原子替换）。
 * 1. 内容完全一致的文件直接跳过，不触碰句柄与 mtime，防止无故触发客户端目录监听卸载插件；
 * 2. 变更文件先写入临时文件再 renameSync 原子替换，彻底避免半写瞬间及 Node v24 fs.cpSync 中文/并发崩溃；
 * 3. 逐级检测符号链接与 Windows junction / reparse point，绝不穿越写入外部位置。
 */
export function copyTreeSafeSync(src, dst, { filter, guardRoot = '', skipExisting = false } = {}) {
  if (typeof filter === 'function' && !filter(src)) return;
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) return;
  const rootForGuard = guardRoot || dst;
  if (findReparsePointInPath(rootForGuard, dst)) return;
  let dstLstat = null;
  try { dstLstat = fs.lstatSync(dst); } catch {}
  if (dstLstat?.isSymbolicLink()) return;
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const childSrc = path.join(src, entry.name);
      if (typeof filter === 'function' && !filter(childSrc)) continue;
      const childDst = path.join(dst, entry.name);
      copyTreeSafeSync(childSrc, childDst, { filter, guardRoot: rootForGuard, skipExisting });
    }
    return;
  }
  if (st.isFile()) {
    if (skipExisting && dstLstat && dstLstat.isFile()) return;
    const srcBuf = fs.readFileSync(src);
    if (dstLstat && dstLstat.isFile() && dstLstat.size === srcBuf.length) {
      const dstBuf = fs.readFileSync(dst);
      if (Buffer.compare(dstBuf, srcBuf) === 0) return;
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const tmpPath = `${dst}.upd-${process.pid}-${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmpPath, srcBuf);
      fs.renameSync(tmpPath, dst);
    } catch {
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
      fs.copyFileSync(src, dst);
    }
  }
}

function recordProtectedSkip(tracker, relPosix, hit, phase = 'sync') {
  if (!tracker || !hit) return;
  if (!Array.isArray(tracker.skippedProtected)) tracker.skippedProtected = [];
  const item = { path: hit.path, rel: relPosix, reason: hit.reason, phase };
  if (!tracker.skippedProtected.some((x) => x.path === item.path && x.rel === item.rel && x.phase === item.phase)) {
    tracker.skippedProtected.push(item);
  }
}

function writeFileAtomicWithBackupSync(dstPath, writeFn, rollbackRoot, relPosix, tracker, { guardRoot = '' } = {}) {
  const rootForGuard = guardRoot || path.dirname(dstPath);
  const reparseHit = findReparsePointInPath(rootForGuard, dstPath);
  if (reparseHit) {
    recordProtectedSkip(tracker, relPosix, reparseHit, 'sync');
    return;
  }
  let dstLstat = null;
  try { dstLstat = fs.lstatSync(dstPath); } catch {}
  if (dstLstat?.isSymbolicLink()) {
    recordProtectedSkip(tracker, relPosix, { path: dstPath, reason: 'symlink_or_junction' }, 'sync');
    return;
  }
  if (dstLstat && dstLstat.isFile()) {
    const bakPath = path.join(rollbackRoot, relPosix);
    fs.mkdirSync(path.dirname(bakPath), { recursive: true });
    fs.copyFileSync(dstPath, bakPath);
    tracker.overwritten.push({ rel: relPosix, dstPath, bakPath });
  } else if (!dstLstat) {
    tracker.createdFiles.push(dstPath);
  }
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  writeFn(dstPath);
}

function syncTreeTrackedSync(src, dst, rollbackRoot, relBase, tracker, { filter, guardRoot = '', skipExisting = false } = {}) {
  if (typeof filter === 'function' && !filter(src)) return;
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) return;
  const rootForGuard = guardRoot || dst;
  const reparseHit = findReparsePointInPath(rootForGuard, dst);
  // 逐级检查目标路径（含祖先目录）：若是 symlink / Windows junction / reparse point，绝不覆盖或穿越写入
  if (reparseHit) {
    recordProtectedSkip(tracker, relBase || dst, reparseHit, 'sync');
    return;
  }
  let dstLstat = null;
  try { dstLstat = fs.lstatSync(dst); } catch {}
  if (dstLstat?.isSymbolicLink()) {
    recordProtectedSkip(tracker, relBase || dst, { path: dst, reason: 'symlink_or_junction' }, 'sync');
    return;
  }
  if (st.isDirectory()) {
    if (!dstLstat) {
      fs.mkdirSync(dst, { recursive: true });
      tracker.createdDirs.push(dst);
    }
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const childSrc = path.join(src, entry.name);
      if (typeof filter === 'function' && !filter(childSrc)) continue;
      const childDst = path.join(dst, entry.name);
      const childRel = relBase ? `${relBase}/${entry.name}` : entry.name;
      syncTreeTrackedSync(childSrc, childDst, rollbackRoot, childRel, tracker, { filter, guardRoot: rootForGuard, skipExisting });
    }
    return;
  }
  if (st.isFile()) {
    if (skipExisting && dstLstat && dstLstat.isFile()) {
      recordProtectedSkip(tracker, relBase || dst, { path: dst, reason: 'preserve_existing_user_file' }, 'sync');
      return;
    }
    const srcBuf = fs.readFileSync(src);
    if (dstLstat && dstLstat.isFile() && dstLstat.size === srcBuf.length) {
      const dstBuf = fs.readFileSync(dst);
      if (Buffer.compare(dstBuf, srcBuf) === 0) return;
    }
    writeFileAtomicWithBackupSync(
      dst,
      (targetPath) => {
        const tmpPath = `${targetPath}.upd-${process.pid}-${Date.now()}.tmp`;
        try {
          fs.writeFileSync(tmpPath, srcBuf);
          fs.renameSync(tmpPath, targetPath);
        } catch {
          try { fs.rmSync(tmpPath, { force: true }); } catch {}
          fs.copyFileSync(src, targetPath);
        }
      },
      rollbackRoot,
      relBase,
      tracker,
      { guardRoot: rootForGuard },
    );
  }
}

function parseByteToken(numStr, unitStr) {
  const num = Number(numStr);
  if (!Number.isFinite(num) || num < 0) return 0;
  const u = String(unitStr || 'B').toLowerCase();
  if (u === 'kib' || u === 'k') return Math.round(num * 1024);
  if (u === 'kb') return Math.round(num * 1000);
  if (u === 'mib' || u === 'm') return Math.round(num * 1024 * 1024);
  if (u === 'mb') return Math.round(num * 1000 * 1000);
  if (u === 'gib' || u === 'g') return Math.round(num * 1024 * 1024 * 1024);
  if (u === 'gb') return Math.round(num * 1000 * 1000 * 1000);
  return Math.round(num);
}

/**
 * 解析 `git clone --progress` 的 stderr 进度片段，提取阶段、百分比、已下载字节数与实时速率。
 * @param {string} chunkText
 */
export function parseGitProgressChunk(chunkText) {
  const raw = String(chunkText || '');
  if (!raw) return null;
  const parts = raw.split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const line = parts[i];
    const mPhase = line.match(/(Receiving objects|Resolving deltas|Updating files):\s+(\d{1,3})%/i);
    if (!mPhase) continue;
    const rawPhase = mPhase[1].toLowerCase();
    const phase = rawPhase.startsWith('receiving')
      ? 'receiving'
      : (rawPhase.startsWith('resolving') ? 'resolving' : 'updating');
    const pct = Math.min(100, Math.max(0, Number(mPhase[2]) || 0));
    let downloadedBytes = 0;
    let speedBps = 0;
    const mStats = line.match(/,\s*([\d.]+)\s*(B|KiB|MiB|GiB|KB|MB|GB)(?:\s*\|\s*([\d.]+)\s*(B|KiB|MiB|GiB|KB|MB|GB)\/s)?/i);
    if (mStats) {
      downloadedBytes = parseByteToken(mStats[1], mStats[2]);
      if (mStats[3] && mStats[4]) {
        speedBps = parseByteToken(mStats[3], mStats[4]);
      }
    }
    return { phase, pct, downloadedBytes, speedBps };
  }
  return null;
}

/**
 * 计算 Git 标准 Blob SHA-1（`blob <byteLength>\0<content>`），用于增量热更新逐文件字节级防篡改/防截断校验。
 */
export function computeGitBlobSha1(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf ?? '');
  return crypto.createHash('sha1').update(`blob ${b.byteLength}\0`, 'utf8').update(b).digest('hex');
}

function isSafeSyncRelativePath(relPath = '') {
  const raw = String(relPath ?? '').trim();
  if (!raw || raw.startsWith('/') || raw.includes('\\')) return false;
  if (/[\u0000-\u001f]/.test(raw)) return false;
  const segs = raw.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..')) return false;
  return true;
}

function isSyncRelevantRelPath(relPath = '') {
  if (!isSafeSyncRelativePath(relPath)) return false;
  const top = relPath.split('/')[0];
  return ITEMS_TO_SYNC.includes(relPath) || ITEMS_TO_SYNC.includes(top);
}

const MAX_INCREMENTAL_COMPARE_FILES = 120;
const INCREMENTAL_CONCURRENCY = 4;

/**
 * 带空闲无数据看门狗（Idle Watchdog）的响应体字节读取器：
 * - 只要上游代理持续有数据块流入，即自动续期空闲计时器（允许慢速代理平稳下完大包，总上限默认 15 分钟）；
 * - 一旦连续 `idleTimeoutMs`（默认 35 秒）无任何新字节到达，立即通过 `Promise.race` + `AbortController` 双保险中断并抛错，根除死锁挂起。
 */
export async function readResponseBytesWithIdleTimeout(res, {
  idleTimeoutMs = 35_000,
  maxTotalMs = 900_000,
  maxBytes = 192 * 1024 * 1024,
  abortController = null,
  onChunkProgress = null,
  label = '更新压缩包',
} = {}) {
  const effIdleMs = Math.max(200, Number(idleTimeoutMs) || 35_000);
  const effMaxTotalMs = Math.max(effIdleMs, Number(maxTotalMs) || 900_000);
  const startedAt = Date.now();
  const totalBytes = Math.max(0, Number(res?.headers?.get?.('content-length')) || 0);
  if (totalBytes > maxBytes) {
    throw new Error(`下载${label}失败：文件体积 (${(totalBytes / 1024 / 1024).toFixed(1)}MB) 超出安全上限`);
  }

  if (!res?.body || typeof res.body.getReader !== 'function') {
    let timer = null;
    try {
      const ab = await Promise.race([
        res.arrayBuffer(),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            try { abortController?.abort(); } catch {}
            reject(new Error(`下载${label}超时（连续 ${Math.round(effIdleMs / 1000)} 秒未收到完整响应），请检查网络或切换更稳定的代理节点`));
          }, effIdleMs);
          timer.unref?.();
        }),
      ]);
      const out = Buffer.from(ab);
      if (out.byteLength > maxBytes) {
        throw new Error(`下载${label}失败：响应体积超出安全上限`);
      }
      return { buffer: out, totalBytes: totalBytes || out.byteLength, speedBps: 0 };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const reader = res.body.getReader();
  const chunks = [];
  let downloadedBytes = 0;
  let winBytes = 0;
  let winStart = startedAt;
  let lastEmitAt = 0;
  let lastSpeedBps = 0;

  const readNextChunk = () => {
    const elapsedTotal = Date.now() - startedAt;
    const remainTotal = effMaxTotalMs - elapsedTotal;
    if (remainTotal <= 0) {
      try { abortController?.abort(); } catch {}
      return Promise.reject(new Error(`下载${label}超出最大允许时长（${Math.round(effMaxTotalMs / 60000)} 分钟），请切换更快的代理节点后重试`));
    }
    const waitMs = Math.min(effIdleMs, remainTotal);
    let chunkTimer = null;
    return Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        chunkTimer = setTimeout(() => {
          try { abortController?.abort(); } catch {}
          reject(new Error(
            waitMs === remainTotal && remainTotal < effIdleMs
              ? `下载${label}超出最大允许时长（${Math.round(effMaxTotalMs / 60000)} 分钟），请切换更快的代理节点后重试`
              : `下载${label}中断：连续 ${Math.max(1, Math.round(effIdleMs / 1000))} 秒未收到新数据，请检查网络或切换更快的代理节点`,
          ));
        }, waitMs);
        chunkTimer.unref?.();
      }),
    ]).finally(() => {
      if (chunkTimer) clearTimeout(chunkTimer);
    });
  };

  try {
    while (true) {
      const { done, value } = await readNextChunk();
      if (done) break;
      if (!value || !value.byteLength) continue;
      downloadedBytes += value.byteLength;
      if (downloadedBytes > maxBytes) {
        try { abortController?.abort(); } catch {}
        throw new Error(`下载${label}失败：已接收数据超出安全上限`);
      }
      chunks.push(Buffer.from(value));
      const now = Date.now();
      winBytes += value.byteLength;
      const winElapsed = now - winStart;
      if (winElapsed >= 400) {
        lastSpeedBps = Math.round((winBytes * 1000) / Math.max(1, winElapsed));
        if (winElapsed >= 1000) {
          winBytes = 0;
          winStart = now;
        }
      }
      if (typeof onChunkProgress === 'function' && now - lastEmitAt >= 250) {
        lastEmitAt = now;
        const speedNow = lastSpeedBps || Math.round((winBytes * 1000) / Math.max(100, now - winStart));
        onChunkProgress({ downloadedBytes, totalBytes, speedBps: speedNow, now });
      }
    }
  } catch (err) {
    try { await reader.cancel(); } catch {}
    throw err;
  }

  const finalSpeed = lastSpeedBps || Math.round((downloadedBytes * 1000) / Math.max(100, Date.now() - startedAt));
  return {
    buffer: Buffer.concat(chunks),
    totalBytes: totalBytes || downloadedBytes,
    speedBps: finalSpeed,
  };
}

async function fetchSingleIncrementalFile({ slug, headSha, relPosix, expectedBlobSha = '', fetchImpl = proxyAwareFetch }) {
  const encodedPath = relPosix.split('/').map((seg) => encodeURIComponent(seg)).join('/');
  const verifyBlob = (buf) => {
    if (expectedBlobSha && /^[0-9a-f]{40}$/i.test(expectedBlobSha)) {
      const actual = computeGitBlobSha1(buf);
      if (actual !== expectedBlobSha.toLowerCase()) {
        throw new Error(`增量文件 ${relPosix} 校验值不匹配（期望 ${expectedBlobSha.slice(0, 7)}，实际 ${actual.slice(0, 7)}）`);
      }
    }
    return buf;
  };

  // 优先走不可变 commitSha 的 raw.githubusercontent.com（无 5 分钟分支缓存）
  try {
    const rawAc = new AbortController();
    let hdrTimer = setTimeout(() => rawAc.abort(), 18_000);
    hdrTimer.unref?.();
    let rawRes;
    try {
      rawRes = await fetchImpl(`https://raw.githubusercontent.com/${slug}/${encodeURIComponent(headSha)}/${encodedPath}`, {
        headers: { 'User-Agent': 'agy-hakimipara-updater', 'Cache-Control': 'no-cache' },
        signal: rawAc.signal,
      });
    } finally {
      clearTimeout(hdrTimer);
    }
    if (rawRes && rawRes.ok) {
      const { buffer } = await readResponseBytesWithIdleTimeout(rawRes, {
        idleTimeoutMs: 20_000,
        maxTotalMs: 120_000,
        maxBytes: 32 * 1024 * 1024,
        abortController: rawAc,
        label: `增量文件 ${relPosix}`,
      });
      return verifyBlob(buffer);
    }
  } catch {}

  // 回退同源 api.github.com Git Blobs / Contents 接口（绕开部分网络环境下 raw 域名阻断）
  if (expectedBlobSha && /^[0-9a-f]{40}$/i.test(expectedBlobSha)) {
    const blobRes = await fetchImpl(
      `https://api.github.com/repos/${slug}/git/blobs/${encodeURIComponent(expectedBlobSha)}`,
      {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'agy-hakimipara-updater' },
        signal: AbortSignal.timeout(25_000),
      },
    );
    if (blobRes && blobRes.ok) {
      const bJson = await blobRes.json();
      const b64 = String(bJson?.content || '').replace(/\s+/g, '');
      if (bJson?.encoding === 'base64' && b64 !== undefined) {
        return verifyBlob(Buffer.from(b64, 'base64'));
      }
    }
  }

  const contentsRes = await fetchImpl(
    `https://api.github.com/repos/${slug}/contents/${encodedPath}?ref=${encodeURIComponent(headSha)}`,
    {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'agy-hakimipara-updater' },
      signal: AbortSignal.timeout(25_000),
    },
  );
  if (contentsRes && contentsRes.ok) {
    const cJson = await contentsRes.json();
    const b64 = String(cJson?.content || '').replace(/\s+/g, '');
    if (cJson?.encoding === 'base64') {
      return verifyBlob(Buffer.from(b64, 'base64'));
    }
  }

  throw new Error(`拉取增量文件失败：${relPosix}`);
}

/**
 * 方式 0：基于本地已安装版本 Commit SHA 的 GitHub 增量极速同步。
 * 仅在 `status === 'ahead' && behind_by === 0`（纯前向迭代）且变更文件数可控时启用，
 * 免去每次小版本更新重复下载 55MB+ 未变动内置表情包；任一环节不满足或校验不通过立即无感回退全量拉取。
 */
async function tryIncrementalPatchToStaging({
  slug,
  baseDir,
  baseSha,
  headSha,
  tmpBase,
  fetchImpl = proxyAwareFetch,
  onDownloadProgress = null,
}) {
  if (!baseDir || !fs.existsSync(path.join(baseDir, 'package.json'))) return null;
  if (!/^[0-9a-f]{40}$/i.test(String(baseSha || '')) || !/^[0-9a-f]{40}$/i.test(String(headSha || ''))) return null;
  if (String(baseSha).toLowerCase() === String(headSha).toLowerCase()) return null;
  try {
    verifyStagingIntegrity(baseDir);
  } catch {
    return null;
  }

  const incStagingDir = path.join(tmpBase, 'staging-incremental');
  try {
    const cmpRes = await fetchImpl(
      `https://api.github.com/repos/${slug}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`,
      {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'agy-hakimipara-updater' },
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!cmpRes || !cmpRes.ok) return null;
    const cmpJson = await cmpRes.json();
    if (!cmpJson || cmpJson.status !== 'ahead' || Number(cmpJson.behind_by || 0) !== 0) return null;
    if (cmpJson.merge_base_commit?.sha && String(cmpJson.merge_base_commit.sha).toLowerCase() !== String(baseSha).toLowerCase()) {
      return null;
    }
    // GitHub Compare API 单页最多返回 300 个变更项；纯删除项无需下载，允许最多 280 个比较项且实际需下载文件 <= 120
    if (!Array.isArray(cmpJson.files) || cmpJson.files.length > 280) return null;

    const pathsToRemoveInStage = new Set();
    const trackedRemovedForProd = new Set();
    const filesToDownload = [];

    for (const f of cmpJson.files) {
      if (!f || typeof f !== 'object') return null;
      const fname = String(f.filename || '').trim();
      const prevName = String(f.previous_filename || '').trim();
      const st = String(f.status || '').trim().toLowerCase();
      if (!isSafeSyncRelativePath(fname)) return null;
      if (prevName && !isSafeSyncRelativePath(prevName)) return null;
      if (st === 'submodule' || String(f.mode || '') === '160000') return null;

      const curRelevant = isSyncRelevantRelPath(fname);
      const prevRelevant = prevName ? isSyncRelevantRelPath(prevName) : false;
      if (!curRelevant && !prevRelevant) continue;

      if (st === 'removed') {
        if (curRelevant) {
          pathsToRemoveInStage.add(fname);
          if (!fname.startsWith('roles/')) trackedRemovedForProd.add(fname);
        }
        continue;
      }
      if (st === 'renamed' && prevRelevant && prevName !== fname) {
        pathsToRemoveInStage.add(prevName);
        if (!prevName.startsWith('roles/')) trackedRemovedForProd.add(prevName);
      }
      if (curRelevant) {
        filesToDownload.push({
          filename: fname,
          sha: String(f.sha || '').trim().toLowerCase(),
        });
      }
    }

    if (filesToDownload.length > MAX_INCREMENTAL_COMPARE_FILES) return null;
    // 确保 package.json 始终与远端 headSha 对齐
    if (!filesToDownload.some((x) => x.filename === 'package.json')) {
      filesToDownload.push({ filename: 'package.json', sha: '' });
    }

    fs.mkdirSync(incStagingDir, { recursive: true });
    const copyFilter = (p) => !p.includes('node_modules') && !p.endsWith('.tmp') && !p.endsWith('.bak');
    for (const rel of ITEMS_TO_SYNC) {
      const srcItem = path.join(baseDir, rel);
      if (!fs.existsSync(srcItem)) continue;
      copyTreeSafeSync(srcItem, path.join(incStagingDir, rel), {
        filter: copyFilter,
        guardRoot: incStagingDir,
      });
    }

    const rootResolved = path.resolve(incStagingDir);
    for (const rmRel of pathsToRemoveInStage) {
      const target = path.resolve(rootResolved, ...rmRel.split('/'));
      const relChk = path.relative(rootResolved, target);
      if (!relChk || relChk.startsWith('..') || path.isAbsolute(relChk)) continue;
      try { fs.rmSync(target, { recursive: true, force: true }); } catch {}
    }

    let completedCount = 0;
    let downloadedBytes = 0;
    const startedAt = Date.now();
    if (typeof onDownloadProgress === 'function') {
      onDownloadProgress({
        percent: 26,
        downloadedBytes: 0,
        totalBytes: 0,
        speedBps: 0,
        detail: `检测到差量更新，正在极速同步 ${filesToDownload.length} 个变更文件…`,
        lastDataAt: startedAt,
      });
    }

    let cursor = 0;
    const workerCount = Math.min(INCREMENTAL_CONCURRENCY, Math.max(1, filesToDownload.length));
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (cursor < filesToDownload.length) {
        const idx = cursor;
        cursor += 1;
        const item = filesToDownload[idx];
        const buf = await fetchSingleIncrementalFile({
          slug,
          headSha,
          relPosix: item.filename,
          expectedBlobSha: item.sha,
          fetchImpl,
        });
        const dstPath = path.resolve(rootResolved, ...item.filename.split('/'));
        const relChk = path.relative(rootResolved, dstPath);
        if (!relChk || relChk.startsWith('..') || path.isAbsolute(relChk)) {
          throw new Error(`拒绝越界增量路径: ${item.filename}`);
        }
        fs.mkdirSync(path.dirname(dstPath), { recursive: true });
        fs.writeFileSync(dstPath, buf);
        trackedRemovedForProd.delete(item.filename);
        completedCount += 1;
        downloadedBytes += buf.byteLength;
        if (typeof onDownloadProgress === 'function') {
          const now = Date.now();
          const speedBps = Math.round((downloadedBytes * 1000) / Math.max(100, now - startedAt));
          const pct = 26 + Math.round((completedCount / Math.max(1, filesToDownload.length)) * 35);
          onDownloadProgress({
            percent: Math.min(61, pct),
            downloadedBytes,
            totalBytes: 0,
            speedBps,
            detail: `正在增量同步变更文件 (${completedCount}/${filesToDownload.length})…`,
            lastDataAt: now,
          });
        }
      }
    }));

    verifyStagingIntegrity(incStagingDir);
    if (!fs.existsSync(path.join(incStagingDir, 'package.json'))) return null;
    return {
      method: 'incremental-patch',
      stagingDir: incStagingDir,
      changedFilesCount: filesToDownload.length,
      removedRelPaths: [...trackedRemovedForProd],
    };
  } catch {
    try { fs.rmSync(incStagingDir, { recursive: true, force: true }); } catch {}
    return null;
  }
}

/**
 * 异步非阻塞子进程执行器（防止在线更新期间阻塞 bridge.js 事件循环导致 OneBot 掉线或代理超时）。
 * 支持 `idleTimeoutMs`：只要子进程持续输出进度（如 git clone --progress），即自动续期空闲看门狗，不被固定短超时误杀。
 */
export function runCommandAsync(
  cmd,
  args,
  { cwd, timeoutMs = 90_000, idleTimeoutMs = 0, windowsVerbatimArguments = false, onStderr = null } = {},
) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let idleTimedOut = false;
    let idleTimer = null;

    const childEnv = { ...process.env };
    applySystemProxyToEnv(childEnv, { includeNodeUseEnvProxy: false });

    const child = spawn(cmd, args, {
      cwd,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments,
    });

    const killChildTree = () => {
      try {
        if (process.platform === 'win32' && child.pid) {
          spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).unref();
        } else {
          child.kill('SIGKILL');
        }
      } catch {}
    };

    const armIdleTimer = () => {
      if (!(idleTimeoutMs > 0) || settled) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        idleTimedOut = true;
        killChildTree();
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    const finish = (status, error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      resolve({ status, stdout, stderr, timedOut, idleTimedOut, error });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChildTree();
    }, timeoutMs);
    timer.unref?.();
    armIdleTimer();

    child.stdout?.on('data', (chunk) => {
      armIdleTimer();
      if (stdout.length < 65536) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      armIdleTimer();
      const text = chunk.toString('utf8');
      if (stderr.length < 65536) stderr += text;
      if (typeof onStderr === 'function') {
        try { onStderr(text); } catch {}
      }
    });
    child.on('error', (err) => finish(null, err));
    child.on('close', (code) => finish(code));
  });
}

async function downloadSourceToStaging({
  slug,
  branch,
  tmpBase,
  baseDir = '',
  baseSha = '',
  headSha = '',
  fetchImpl = proxyAwareFetch,
  allowGitClone = fetchImpl === proxyAwareFetch,
  tarballIdleTimeoutMs = 35_000,
  tarballMaxTotalMs = 900_000,
  onDownloadProgress = null,
}) {
  // 方式 0：当本地已有旧版 Commit SHA 时，优先尝试 GitHub Compare 差量极速同步（仅下载百 KB 级变更源码，跳过 55MB+ 未变表情包）
  const incRes = await tryIncrementalPatchToStaging({
    slug,
    baseDir,
    baseSha,
    headSha,
    tmpBase,
    fetchImpl,
    onDownloadProgress,
  });
  if (incRes) {
    return incRes;
  }

  // 方式 A：在独立子目录 staging-git 中异步执行 git shallow clone（空闲无输出 45s 自动判定断流，有持续进度最长放宽至 15 分钟）
  if (allowGitClone) {
    const gitStagingDir = path.join(tmpBase, 'staging-git');
    let gitLastBytes = 0;
    let gitLastAt = Date.now();
    const gitClone = await runCommandAsync(
      'git',
      [
        '-c', 'http.lowSpeedLimit=1024',
        '-c', 'http.lowSpeedTime=25',
        'clone', '--progress', '--depth', '1', '--branch', branch,
        `https://github.com/${slug}.git`,
        gitStagingDir,
      ],
      {
        timeoutMs: 900_000,
        idleTimeoutMs: 45_000,
        onStderr: (chunkText) => {
          if (typeof onDownloadProgress !== 'function') return;
          const parsed = parseGitProgressChunk(chunkText);
          if (!parsed) return;
          const now = Date.now();
          if (parsed.downloadedBytes > gitLastBytes) {
            gitLastBytes = parsed.downloadedBytes;
            gitLastAt = now;
          }
          const pct = parsed.phase === 'receiving'
            ? 25 + Math.round((parsed.pct / 100) * 33)
            : (parsed.phase === 'resolving' ? 58 + Math.round((parsed.pct / 100) * 4) : 62);
          const detail = parsed.phase === 'receiving'
            ? `正在通过 Git 拉取源码 (${parsed.pct}%)…`
            : (parsed.phase === 'resolving' ? `正在索引 Git 对象 (${parsed.pct}%)…` : '正在检出文件…');
          onDownloadProgress({
            percent: pct,
            downloadedBytes: parsed.downloadedBytes || gitLastBytes,
            totalBytes: 0,
            speedBps: parsed.speedBps,
            detail,
            lastDataAt: gitLastAt,
          });
        },
      },
    );
    if (gitClone.status === 0 && fs.existsSync(path.join(gitStagingDir, 'package.json'))) {
      return { method: 'git-clone', stagingDir: gitStagingDir, removedRelPaths: [] };
    }
    // Windows 下被杀死的 git 进程可能短暂持有目录句柄，忽略清理异常并改用全新独立目录 staging-tarball，根除 EPERM！
    try { fs.rmSync(gitStagingDir, { recursive: true, force: true }); } catch {}
  }

  // 方式 B：在全新的独立目录 staging-tarball 流式下载 GitHub 官方 tar.gz（基于数据活动的空闲超时看门狗，慢速不误杀、断流不挂死）
  const tarStagingDir = path.join(tmpBase, 'staging-tarball');
  fs.mkdirSync(tarStagingDir, { recursive: true });
  const tarUrl = `https://codeload.github.com/${slug}/tar.gz/refs/heads/${encodeURIComponent(branch)}`;
  const tarAc = new AbortController();
  const headerTimeoutMs = Math.max(500, Math.min(30_000, Number(tarballIdleTimeoutMs) || 30_000));
  let headerTimer = setTimeout(() => tarAc.abort(), headerTimeoutMs);
  headerTimer.unref?.();
  let res;
  try {
    res = await fetchImpl(tarUrl, {
      headers: { 'User-Agent': 'agy-hakimipara-updater' },
      signal: tarAc.signal,
    });
  } catch (err) {
    if (tarAc.signal.aborted) {
      throw new Error(`连接 GitHub 下载压缩包超时（${Math.max(1, Math.round(headerTimeoutMs / 1000))} 秒未响应），请检查代理节点是否畅通`);
    }
    throw err;
  } finally {
    clearTimeout(headerTimer);
  }
  if (!res.ok) {
    throw new Error(`下载更新压缩包失败（HTTP ${res.status}）`);
  }
  const { buffer: buf, totalBytes, speedBps: speedFinal } = await readResponseBytesWithIdleTimeout(res, {
    idleTimeoutMs: tarballIdleTimeoutMs,
    maxTotalMs: tarballMaxTotalMs,
    abortController: tarAc,
    label: '更新压缩包',
    onChunkProgress: ({ downloadedBytes, totalBytes: tot, speedBps, now }) => {
      if (typeof onDownloadProgress !== 'function') return;
      const pct = tot > 0
        ? 25 + Math.round((Math.min(1, downloadedBytes / tot)) * 37)
        : Math.min(58, 25 + Math.floor(downloadedBytes / 122880));
      onDownloadProgress({
        percent: pct,
        downloadedBytes,
        totalBytes: tot,
        speedBps,
        detail: '正在从 GitHub 下载压缩包…',
        lastDataAt: now,
      });
    },
  });
  if (typeof onDownloadProgress === 'function') {
    onDownloadProgress({
      percent: 62,
      downloadedBytes: buf.byteLength,
      totalBytes: totalBytes || buf.byteLength,
      speedBps: speedFinal,
      detail: '源码压缩包下载完成，准备解压…',
      lastDataAt: Date.now(),
    });
  }
  try {
    extractTarGzBufferSync(buf, tarStagingDir, { stripComponents: 1 });
  } catch (err) {
    throw new Error(`解压更新包失败：${err?.message ?? err}`);
  }
  if (!fs.existsSync(path.join(tarStagingDir, 'package.json'))) {
    throw new Error('解压更新包失败：未找到有效插件根目录 package.json');
  }
  return { method: 'tarball', stagingDir: tarStagingDir, removedRelPaths: [] };
}

/**
 * 执行一键在线无损更新：
 * 异步拉取最新源码 -> 校验完整性 -> 按需异步补装新增依赖 -> 安全覆盖已安装插件目录 -> 写入 .install-meta.json
 */
export async function performOnlineUpdate({
  codeRoot = CODE_ROOT,
  targetPluginDir = '',
  repo = '',
  branch = '',
  channel = '',
  betaBranch = DEFAULT_BETA_BRANCH,
  fetchImpl = proxyAwareFetch,
  sourceTarballDir = '', // 仅供离线单元测试注入本地模拟上游目录
  onProgress = null,
  _beforeFinalizeTestHook = null,
  _depsBackupTestHook = null,
  _rollbackInjectTestHook = null,
} = {}) {
  const emit = (stage, percent, detail, extra = {}) => {
    try {
      onProgress?.({ stage, percent, detail, ...extra, at: Date.now() });
    } catch {}
  };
  const safeBetaBranch = isSafeGitBranchName(betaBranch) ? String(betaBranch).trim() : DEFAULT_BETA_BRANCH;
  const explicitBranch = String(branch || '').trim();
  const effectiveChannel = channel
    ? normalizeUpdateChannel(channel, 'stable')
    : (explicitBranch ? inferUpdateChannel({ branch: explicitBranch, betaBranch: safeBetaBranch }) : 'stable');
  const effectiveBranch = explicitBranch || (effectiveChannel === 'beta' ? safeBetaBranch : DEFAULT_BRANCH);
  if (!isSafeGitBranchName(effectiveBranch)) {
    throw new Error(`非法的更新分支名称：${effectiveBranch}`);
  }
  const dstDir = targetPluginDir ? path.resolve(targetPluginDir) : getInstalledPluginDir();

  // 安全保护：若当前直接在带有 .git 的本地开发仓库运行且目标也是该开发仓库，检查是否有未提交改动
  if (path.resolve(codeRoot) === dstDir && fs.existsSync(path.join(dstDir, '.git'))) {
    const dirty = spawnSync('git', ['status', '--porcelain'], { cwd: dstDir, encoding: 'utf8', windowsHide: true });
    if (dirty.status === 0 && dirty.stdout.trim()) {
      throw new Error('当前处于 Git 开发仓库且存在未提交的本地修改，已拒绝覆盖以保护你的代码');
    }
  }

  emit('prepare', 8, '校验磁盘空间与本地版本…');
  assertSufficientDiskSpace(path.dirname(dstDir), 150);

  const localBefore = getLocalVersionInfo(dstDir, { force: true });
  const slug = resolveRepoSlug(codeRoot, repo || localBefore.repo);
  let remoteInfo = null;

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimipara-online-update-'));
  let stagingDir = path.join(tmpBase, 'staging-mock');
  let keepRollbackMaterial = false;

  try {
    let method = 'local-mock';
    let removedRelPaths = [];
    if (sourceTarballDir && fs.existsSync(sourceTarballDir)) {
      emit('download', 32, '读取离线更新源…');
      copyTreeSafeSync(sourceTarballDir, stagingDir);
      const pkg = JSON.parse(fs.readFileSync(path.join(stagingDir, 'package.json'), 'utf8'));
      remoteInfo = {
        repo: slug,
        branch: effectiveBranch,
        version: String(pkg.version || '2.0.0'),
        commitSha: 'ffffffffffffffffffffffffffffffffffffffff',
        shortSha: 'fffffff',
        commitDate: new Date().toISOString(),
        commitMessage: 'offline test update',
      };
      emit('download', 62, '源码就绪，准备校验…');
    } else {
      const chanLabel = effectiveChannel === 'beta' ? `Beta 分支 (${effectiveBranch})` : `正式版分支 (${effectiveBranch})`;
      emit('remote', 18, `连接 GitHub 获取 ${chanLabel} 最新版本信息…`);
      try {
        remoteInfo = await fetchRemoteLatestInfo({ repo: slug, branch: effectiveBranch, fetchImpl });
      } catch (err) {
        if (err?.code === 'BRANCH_NOT_FOUND') {
          throw new Error(`远端仓库 ${slug} 暂未发布分支「${effectiveBranch}」（当前暂无可用 Beta 尝鲜包，请先推送该分支或切回正式版通道）`);
        }
        throw err;
      }
      emit('download', 25, `正在从 GitHub 下载 ${chanLabel} 最新源码…`, { speedBps: 0, downloadedBytes: 0, totalBytes: 0, lastDataAt: Date.now() });
      const dl = await downloadSourceToStaging({
        slug,
        branch: effectiveBranch,
        tmpBase,
        baseDir: dstDir,
        baseSha: localBefore.commitSha,
        headSha: remoteInfo.commitSha,
        fetchImpl,
        onDownloadProgress: (dp) => {
          emit('download', dp.percent, dp.detail || '正在从 GitHub 下载最新源码…', {
            speedBps: dp.speedBps || 0,
            downloadedBytes: dp.downloadedBytes || 0,
            totalBytes: dp.totalBytes || 0,
            lastDataAt: dp.lastDataAt || Date.now(),
          });
        },
      });
      method = dl.method;
      stagingDir = dl.stagingDir;
      removedRelPaths = Array.isArray(dl.removedRelPaths) ? dl.removedRelPaths : [];
      emit('download', 62, method === 'incremental-patch' ? '增量源码同步完成，准备校验…' : '源码下载完成，准备校验…', { speedBps: 0 });
      const gitHead = readGitHeadMeta(stagingDir);
      if (gitHead?.commitSha) {
        remoteInfo.commitSha = gitHead.commitSha;
        remoteInfo.shortSha = gitHead.commitSha.slice(0, 7);
        remoteInfo.commitDate = gitHead.commitDate || remoteInfo.commitDate;
        remoteInfo.commitMessage = gitHead.commitMessage || remoteInfo.commitMessage;
      }
    }

    emit('verify', 68, '校验文件完整性…', { speedBps: 0 });
    verifyStagingIntegrity(stagingDir);

    fs.mkdirSync(dstDir, { recursive: true });
    const depsUnchanged = fs.existsSync(path.join(dstDir, 'node_modules', '@modelcontextprotocol', 'sdk'))
      && sameDependencies(path.join(dstDir, 'package.json'), path.join(stagingDir, 'package.json'));

    const prebuiltOfflineMods = Boolean(
      sourceTarballDir && fs.existsSync(path.join(stagingDir, 'node_modules', '@modelcontextprotocol', 'sdk')),
    );
    if (!depsUnchanged && !prebuiltOfflineMods) {
      emit('deps', 70, '检测到依赖变更，正在预安装并校验依赖…');
      const npmArgs = ['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'];
      const npmRes = process.platform === 'win32'
        ? await runCommandAsync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"npm.cmd ${npmArgs.join(' ')}"`], {
            cwd: stagingDir,
            timeoutMs: 180_000,
            windowsVerbatimArguments: true,
          })
        : await runCommandAsync('npm', npmArgs, {
            cwd: stagingDir,
            timeoutMs: 180_000,
          });
      if (npmRes.status !== 0) {
        throw new Error(`安装更新后的 npm 依赖失败（已中止覆盖生产目录）：${(npmRes.stderr || npmRes.stdout || '').slice(0, 300)}`);
      }
    }

    const rollbackDir = path.join(tmpBase, 'rollback');
    fs.mkdirSync(rollbackDir, { recursive: true });
    const tracker = {
      overwritten: [],
      createdFiles: [],
      createdDirs: [],
      skippedProtected: [],
    };
    const syncFilter = (p) => !p.includes('node_modules') && !p.endsWith('.tmp') && !p.endsWith('.bak');

    const dstMods = path.join(dstDir, 'node_modules');
    const backupMods = path.join(dstDir, `.node_modules.rollback-${process.pid}-${Date.now()}`);
    let movedOldModsToBackup = false;
    const selfUpdateLockPath = acquireSelfUpdateLock(dstDir, {
      version: remoteInfo?.version || '',
      commitSha: remoteInfo?.commitSha || '',
    });

    try {
      for (let idx = 0; idx < ITEMS_TO_SYNC.length; idx += 1) {
        const rel = ITEMS_TO_SYNC[idx];
        const pct = 74 + Math.round(((idx + 1) / Math.max(1, ITEMS_TO_SYNC.length)) * 14);
        emit('sync', pct, `同步目录 (${idx + 1}/${ITEMS_TO_SYNC.length})：${rel}`);
        const srcItem = path.join(stagingDir, rel);
        if (!fs.existsSync(srcItem)) continue;
        syncTreeTrackedSync(srcItem, path.join(dstDir, rel), rollbackDir, rel, tracker, {
          filter: syncFilter,
          guardRoot: dstDir,
          skipExisting: rel === 'roles',
        });
      }

      // 若全量包或增量包已将历史内置扩展表情迁出 assets/stickers/，自动纳入带回滚备份的清理清单（仅限插件代码目录）
      const effectiveRemovedRels = new Set(removedRelPaths);
      if (fs.existsSync(path.join(stagingDir, 'assets', 'stickers'))) {
        for (const retiredPack of ['gemini-neko', 'gemini-flash']) {
          if (fs.existsSync(path.join(stagingDir, 'assets', 'stickers', retiredPack))) continue;
          const oldPackDir = path.join(dstDir, 'assets', 'stickers', retiredPack);
          if (!fs.existsSync(oldPackDir) || findReparsePointInPath(dstDir, oldPackDir)) continue;
          try {
            if (!fs.lstatSync(oldPackDir).isDirectory()) continue;
            for (const ent of fs.readdirSync(oldPackDir, { withFileTypes: true })) {
              if (ent.isFile()) effectiveRemovedRels.add(`assets/stickers/${retiredPack}/${ent.name}`);
            }
          } catch {}
        }
      }

      for (const rmRel of effectiveRemovedRels) {
        if (!isSafeSyncRelativePath(rmRel) || rmRel.startsWith('roles/')) continue;
        const dstItem = path.join(dstDir, ...rmRel.split('/'));
        const reparseHit = findReparsePointInPath(dstDir, dstItem);
        if (reparseHit) {
          recordProtectedSkip(tracker, rmRel, reparseHit, 'sync');
          continue;
        }
        let st = null;
        try { st = fs.lstatSync(dstItem); } catch {}
        if (!st) continue;
        if (st.isSymbolicLink()) {
          recordProtectedSkip(tracker, rmRel, { path: dstItem, reason: 'symlink_or_junction' }, 'sync');
          continue;
        }
        if (st.isFile() && syncFilter(dstItem)) {
          const bakPath = path.join(rollbackDir, rmRel);
          fs.mkdirSync(path.dirname(bakPath), { recursive: true });
          fs.copyFileSync(dstItem, bakPath);
          tracker.overwritten.push({ rel: rmRel, dstPath: dstItem, bakPath });
          fs.rmSync(dstItem, { force: true });
          try {
            const parentDir = path.dirname(dstItem);
            if (fs.readdirSync(parentDir).length === 0) fs.rmdirSync(parentDir);
          } catch {}
        }
      }

      if (!depsUnchanged) {
        emit('deps', 89, '同步更新后的依赖目录…');
        const stageMods = path.join(stagingDir, 'node_modules');
        if (fs.existsSync(stageMods)) {
          if (fs.existsSync(dstMods)) {
            try {
              if (typeof _depsBackupTestHook === 'function') {
                await _depsBackupTestHook({ dstMods, backupMods });
              }
              fs.renameSync(dstMods, backupMods);
              movedOldModsToBackup = true;
            } catch (backupErr) {
              throw new Error(`备份旧版 node_modules 失败（已中止替换依赖并保留原依赖目录）：${backupErr?.message ?? backupErr}`);
            }
          }
          try {
            fs.renameSync(stageMods, dstMods);
          } catch {
            const npmArgs = ['install', '--omit=dev', '--no-audit', '--no-fund', '--prefer-offline', '--ignore-scripts'];
            const npmRes2 = process.platform === 'win32'
              ? await runCommandAsync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"npm.cmd ${npmArgs.join(' ')}"`], {
                  cwd: dstDir,
                  timeoutMs: 180_000,
                  windowsVerbatimArguments: true,
                })
              : await runCommandAsync('npm', npmArgs, { cwd: dstDir, timeoutMs: 180_000 });
            if (npmRes2.status !== 0) {
              throw new Error(`同步 npm 依赖到生产目录失败：${(npmRes2.stderr || npmRes2.stdout || '').slice(0, 300)}`);
            }
          }
        }
      }

      emit('finalize', 92, '写入版本元信息并复核完整性…');
      if (typeof _beforeFinalizeTestHook === 'function') {
        await _beforeFinalizeTestHook({ dstDir, stagingDir });
      }
      let finalVersion = remoteInfo.version || localBefore.version || '2.0.0';
      try {
        const newPkg = JSON.parse(fs.readFileSync(path.join(dstDir, 'package.json'), 'utf8'));
        if (newPkg?.version) finalVersion = String(newPkg.version);
      } catch {}

      const finalChannel = inferUpdateChannel({
        channel: effectiveChannel,
        branch: effectiveBranch,
        version: finalVersion,
        betaBranch: safeBetaBranch,
      });
      const metaPayload = {
        version: finalVersion,
        channel: finalChannel,
        commitSha: remoteInfo.commitSha,
        commitDate: remoteInfo.commitDate,
        commitMessage: remoteInfo.commitMessage,
        installedAt: new Date().toISOString(),
        repo: slug,
        branch: effectiveBranch,
        method,
      };
      writeFileAtomicWithBackupSync(
        path.join(dstDir, INSTALL_META_FILE),
        (p) => fs.writeFileSync(p, `${JSON.stringify(metaPayload, null, 2)}\n`, 'utf8'),
        rollbackDir,
        INSTALL_META_FILE,
        tracker,
        { guardRoot: dstDir },
      );

      verifyStagingIntegrity(dstDir);
      if (movedOldModsToBackup) {
        try { fs.rmSync(backupMods, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
      }
    } catch (applyErr) {
      const rollbackErrors = [];
      for (const filePath of [...tracker.createdFiles].reverse()) {
        try {
          if (typeof _rollbackInjectTestHook === 'function') {
            await _rollbackInjectTestHook({ rel: path.relative(dstDir, filePath).replace(/\\/g, '/'), dstItem: filePath, bakItem: rollbackDir, kind: 'createdFile' });
          }
          const rbHit = findReparsePointInPath(dstDir, filePath);
          if (rbHit) {
            recordProtectedSkip(tracker, path.relative(dstDir, filePath).replace(/\\/g, '/'), rbHit, 'rollback');
            continue;
          }
          const st = fs.lstatSync(filePath);
          if (!st.isSymbolicLink() && !st.isDirectory()) {
            fs.rmSync(filePath, { force: true, maxRetries: 2, retryDelay: 30 });
          }
        } catch (rbFileErr) {
          if (rbFileErr?.code !== 'ENOENT') {
            const relLabel = path.relative(dstDir, filePath).replace(/\\/g, '/') || filePath;
            rollbackErrors.push(`清理新建文件 ${relLabel}: ${rbFileErr?.message ?? rbFileErr}`);
          }
        }
      }
      for (const dirPath of [...tracker.createdDirs].reverse()) {
        try {
          if (typeof _rollbackInjectTestHook === 'function') {
            await _rollbackInjectTestHook({ rel: path.relative(dstDir, dirPath).replace(/\\/g, '/'), dstItem: dirPath, bakItem: rollbackDir, kind: 'createdDir' });
          }
          const rbHit = findReparsePointInPath(dstDir, dirPath);
          if (rbHit) {
            recordProtectedSkip(tracker, path.relative(dstDir, dirPath).replace(/\\/g, '/'), rbHit, 'rollback');
            continue;
          }
          const st = fs.lstatSync(dirPath);
          if (!st.isSymbolicLink() && st.isDirectory() && fs.readdirSync(dirPath).length === 0) {
            fs.rmdirSync(dirPath);
          }
        } catch (rbDirErr) {
          if (rbDirErr?.code !== 'ENOENT') {
            const relLabel = path.relative(dstDir, dirPath).replace(/\\/g, '/') || dirPath;
            rollbackErrors.push(`清理新建目录 ${relLabel}: ${rbDirErr?.message ?? rbDirErr}`);
          }
        }
      }
      for (const item of tracker.overwritten) {
        try {
          if (typeof _rollbackInjectTestHook === 'function') {
            await _rollbackInjectTestHook({ rel: item.rel, dstItem: item.dstPath, bakItem: item.bakPath });
          }
          const rbHit = findReparsePointInPath(dstDir, item.dstPath);
          if (rbHit) {
            recordProtectedSkip(tracker, item.rel, rbHit, 'rollback');
            continue;
          }
          if (fs.existsSync(item.bakPath)) {
            let dstSt = null;
            try { dstSt = fs.lstatSync(item.dstPath); } catch {}
            if (dstSt?.isSymbolicLink()) continue;
            fs.mkdirSync(path.dirname(item.dstPath), { recursive: true });
            const tmpPath = `${item.dstPath}.rb-${process.pid}-${Date.now()}.tmp`;
            try {
              fs.copyFileSync(item.bakPath, tmpPath);
              fs.renameSync(tmpPath, item.dstPath);
            } catch {
              try { fs.rmSync(tmpPath, { force: true }); } catch {}
              fs.copyFileSync(item.bakPath, item.dstPath);
            }
          } else {
            rollbackErrors.push(`缺少回滚备份文件 ${item.rel}`);
          }
        } catch (rbErr) {
          rollbackErrors.push(`${item.rel}: ${rbErr?.message ?? rbErr}`);
        }
      }
      if (movedOldModsToBackup && fs.existsSync(backupMods)) {
        try {
          if (fs.existsSync(dstMods)) {
            fs.rmSync(dstMods, { recursive: true, force: true, maxRetries: 2, retryDelay: 30 });
          }
          fs.renameSync(backupMods, dstMods);
        } catch (modsRbErr) {
          rollbackErrors.push(`node_modules: ${modsRbErr?.message ?? modsRbErr}`);
        }
      }
      if (tracker.skippedProtected.length > 0) {
        applyErr.skippedProtected = [...tracker.skippedProtected];
      }
      if (rollbackErrors.length > 0) {
        keepRollbackMaterial = true;
        const wrapped = new Error(`${applyErr?.message ?? applyErr}；回滚未完全成功（恢复材料已保留在 ${rollbackDir}${movedOldModsToBackup ? ` 与 ${backupMods}` : ''}）：${rollbackErrors.join('；')}`);
        if (tracker.skippedProtected.length > 0) wrapped.skippedProtected = [...tracker.skippedProtected];
        throw wrapped;
      }
      throw applyErr;
    }

    return {
      ok: true,
      updated: localBefore.commitSha.toLowerCase() !== remoteInfo.commitSha.toLowerCase(),
      method,
      depsReinstalled: !depsUnchanged,
      targetDir: dstDir,
      previous: localBefore,
      current: getLocalVersionInfo(dstDir, { force: true }),
      skippedProtected: [...tracker.skippedProtected],
    };
  } finally {
    if (typeof selfUpdateLockPath === 'string' && selfUpdateLockPath) {
      releaseSelfUpdateLock(dstDir);
    }
    if (!keepRollbackMaterial) {
      try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
    }
  }
}

export const CONSOLE_MCP_SERVER_NAME = 'agy-hakimipara_console';
export const PENDING_CONSOLE_MCP_REFRESH_REL = path.join('state', 'pending-console-mcp-refresh.json');

/**
 * 记录待执行的控制台 MCP 刷新标记（供热更新完成并重启出新版桥接进程后执行 RefreshMcpServers 刷新 agy-hakimipara_console，
 * 避免旧桥接退出前抢先重启控制台 MCP 切断更新弹窗轮询，同时彻底消除更新前后进程句柄不一致）。
 */
export function markPendingConsoleMcpRefresh(dataDir, meta = {}) {
  if (!dataDir) return false;
  try {
    const markerPath = path.join(dataDir, PENDING_CONSOLE_MCP_REFRESH_REL);
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(markerPath, JSON.stringify({
      serverName: CONSOLE_MCP_SERVER_NAME,
      version: String(meta?.version || ''),
      shortSha: String(meta?.shortSha || ''),
      markedAt: Date.now(),
    }), 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * 调用宿主 LanguageServer RefreshMcpServers 刷新 agy-hakimipara_console 进程句柄。
 */
export async function refreshConsoleMcpServer({
  discoverClientLanguageServer,
  callClientLsRpc,
  timeoutMs = 3500,
  log = null,
} = {}) {
  if (typeof discoverClientLanguageServer !== 'function' || typeof callClientLsRpc !== 'function') {
    return { ok: false, refreshed: false, reason: 'missing_ls_fn' };
  }
  try {
    const ep = await discoverClientLanguageServer({ force: true });
    if (!ep) return { ok: false, refreshed: false, reason: 'no_endpoint' };
    await callClientLsRpc(
      ep,
      'exa.language_server_pb.LanguageServerService/RefreshMcpServers',
      { serverName: CONSOLE_MCP_SERVER_NAME },
      timeoutMs,
    );
    log?.(`[updater] 已通知客户端宿主刷新 ${CONSOLE_MCP_SERVER_NAME} MCP 服务句柄`);
    return { ok: true, refreshed: true, serverName: CONSOLE_MCP_SERVER_NAME };
  } catch (err) {
    log?.(`[updater] 刷新 ${CONSOLE_MCP_SERVER_NAME} 警告（已忽略）: ${err?.message ?? err}`);
    return { ok: false, refreshed: false, error: err?.message ?? String(err) };
  }
}

export const LAST_SYNCED_CONSOLE_MCP_REL = path.join('state', 'last-synced-console-mcp.json');

/**
 * 新版桥接进程启动上线后检查并刷新宿主 agy-hakimipara_console 进程句柄：
 * 1) 消费热更新写下的 pending-console-mcp-refresh.json 标记；
 * 2) 同时比对当前运行版本号 currentVersion 与上次已同步版本（解决从旧版/beta.7 在线升级上来时，旧桥接内存中尚无标记写出逻辑导致未刷新的盲区）。
 */
export function consumePendingConsoleMcpRefresh({
  dataDir,
  currentVersion = '',
  discoverClientLanguageServer,
  callClientLsRpc,
  delayMs = 1800,
  timeoutMs = 3500,
  maxAgeMs = 10 * 60 * 1000,
  log = null,
} = {}) {
  if (!dataDir) return Promise.resolve({ ok: true, consumed: false });
  const markerPath = path.join(dataDir, PENDING_CONSOLE_MCP_REFRESH_REL);
  const syncedPath = path.join(dataDir, LAST_SYNCED_CONSOLE_MCP_REL);
  const hasMarker = fs.existsSync(markerPath);
  let markerValid = false;
  if (hasMarker) {
    let parsed = null;
    try {
      parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    } catch {}
    try {
      fs.rmSync(markerPath, { force: true });
    } catch {}
    const markedAt = Number(parsed?.markedAt) || 0;
    markerValid = !(markedAt > 0 && Date.now() - markedAt > maxAgeMs);
  }

  const cleanVer = String(currentVersion || '').trim();
  let versionChanged = false;
  if (cleanVer) {
    let prevSyncedVer = '';
    try {
      const prev = JSON.parse(fs.readFileSync(syncedPath, 'utf8'));
      prevSyncedVer = String(prev?.version || '').trim();
    } catch {}
    if (prevSyncedVer !== cleanVer) {
      versionChanged = true;
    }
  }

  if (!markerValid && !versionChanged) {
    return Promise.resolve({ ok: true, consumed: false, expired: hasMarker && !markerValid });
  }

  return new Promise((resolve) => {
    const waitMs = Math.max(0, Number(delayMs) || 0);
    const timer = setTimeout(() => {
      void refreshConsoleMcpServer({
        discoverClientLanguageServer,
        callClientLsRpc,
        timeoutMs,
        log,
      }).then((res) => {
        if (res?.ok && cleanVer) {
          try {
            fs.mkdirSync(path.dirname(syncedPath), { recursive: true });
            fs.writeFileSync(syncedPath, JSON.stringify({
              serverName: CONSOLE_MCP_SERVER_NAME,
              version: cleanVer,
              syncedAt: Date.now(),
            }), 'utf8');
          } catch {}
        }
        resolve({ ...res, consumed: true, reason: markerValid ? 'marker' : 'version_change' });
      });
    }, waitMs);
    timer.unref?.();
  });
}

