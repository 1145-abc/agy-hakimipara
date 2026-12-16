/**
 * 外部微信 4.x 桥接软件（whale_girl / Webrige）本机自动探测与无窗托管启动器
 * (src/whale-bridge-launcher.js)
 *
 * 净室（Clean-Room）进程级外部托管实现，零外部仓库代码复制：
 * 1. 用户自行在电脑安装独立的 `whale_girl` 或 `Webrige` 发行包；
 * 2. 本模块只读扫描常见安装目录与卸载注册表项，识别其内置的 Python 运行时、bridge 模块入口与
 *    wechatauto 驱动版本（如 Webrige 自带的 1.3.0.2 支持微信 4.2.0.53）；
 * 3. 在哈基米自己的 `<STATE_DIR>/whale-bridge-managed/` 隔离沙箱内生成桥接 `config.json` 与净室引导脚本，
 *    绝不修改用户原软件安装目录中的任何文件；
 * 4. 通过 `WHALE_BOT_URL` 与 `WHALE_BOT_TOKEN` 环境变量直拉外部 Python `bridge` 进程连入哈基米网关，
 *    绕过外部软件自带的启动器外壳与命名管道，完整保留零焦点后台发送（bg_sender）、表情包、图片/文件发送与语音转写，
 *    并对退出码 7（微信重启/切号）与意外退出提供自动退避自愈及脱敏实时日志。
 */

import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_LOG_LINES = 300;
const CRASH_WINDOW_MS = 120_000;
const MAX_CRASHES_IN_WINDOW = 5;
const EXIT_WECHAT_RESTART = 7;
const WEBRIGE_INNO_APP_ID = '{6FC1C8AC-DD8B-445D-8F32-F75F11A322B0}_is1';

export const DEFAULT_WHALE_MANAGED_LAUNCHER_CONFIG = Object.freeze({
  autoStart: false,
  autoRestart: true,
  installDir: '',
  installPath: '',
  preferredFlavor: 'auto', // 'auto' | 'webrige' | 'whale_girl'
  account: '',
  dbDir: '',
  backgroundSend: true,
  zeroFocusSend: true,
  stickersEnabled: true,
  voiceEnabled: true,
});

export function normalizeWhaleManagedLauncherConfig(raw = {}, existing = DEFAULT_WHALE_MANAGED_LAUNCHER_CONFIG) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const prev = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? existing
    : DEFAULT_WHALE_MANAGED_LAUNCHER_CONFIG;
  const pickBool = (k, def) => (src[k] !== undefined ? Boolean(src[k]) : (prev[k] !== undefined ? Boolean(prev[k]) : def));
  const pickStr = (k, maxLen = 400) => String(src[k] !== undefined ? src[k] : (prev[k] ?? ''))
    .replace(/[\r\n\0]/g, '')
    .trim()
    .slice(0, maxLen);
  const rawInstallDir = src.installDir !== undefined
    ? src.installDir
    : (src.installPath !== undefined ? src.installPath : (prev.installDir ?? prev.installPath ?? ''));
  const installDir = String(rawInstallDir).replace(/[\r\n\0]/g, '').trim().slice(0, 520);
  const backgroundSend = src.backgroundSend !== undefined
    ? Boolean(src.backgroundSend)
    : (src.zeroFocusSend !== undefined
      ? Boolean(src.zeroFocusSend)
      : (prev.backgroundSend !== undefined ? Boolean(prev.backgroundSend) : (prev.zeroFocusSend !== undefined ? Boolean(prev.zeroFocusSend) : true)));
  const stickersEnabled = src.stickersEnabled !== undefined
    ? Boolean(src.stickersEnabled)
    : (src.enableSticker !== undefined ? Boolean(src.enableSticker) : (prev.stickersEnabled !== undefined ? Boolean(prev.stickersEnabled) : true));
  const voiceEnabled = src.voiceEnabled !== undefined
    ? Boolean(src.voiceEnabled)
    : (src.enableVoice !== undefined ? Boolean(src.enableVoice) : (prev.voiceEnabled !== undefined ? Boolean(prev.voiceEnabled) : true));
  const rawFlavor = pickStr('preferredFlavor', 32).toLowerCase();
  const preferredFlavor = ['auto', 'webrige', 'whale_girl'].includes(rawFlavor) ? rawFlavor : 'auto';
  return {
    autoStart: pickBool('autoStart', false),
    autoRestart: pickBool('autoRestart', true),
    installDir,
    installPath: installDir,
    preferredFlavor,
    account: pickStr('account', 96),
    dbDir: pickStr('dbDir', 520),
    backgroundSend,
    zeroFocusSend: backgroundSend,
    stickersEnabled,
    voiceEnabled,
  };
}

function compareSemverLike(a = '', b = '') {
  const pa = String(a || '').split(/[^0-9]+/).filter(Boolean).map(Number);
  const pb = String(b || '').split(/[^0-9]+/).filter(Boolean).map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va !== vb) return va - vb;
  }
  return 0;
}

function isExecutableFile(p) {
  if (!p) return false;
  try {
    const st = fs.statSync(p);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function readDriverVersionFromMetadataFile(metaFile) {
  try {
    if (!fs.existsSync(metaFile)) return '';
    const raw = fs.readFileSync(metaFile, 'utf8');
    const m = /^Version:\s*([0-9][0-9A-Za-z._-]*)/m.exec(raw);
    return m ? String(m[1]).trim() : '';
  } catch {
    return '';
  }
}

function probeWechatAutoDriverVersion(installRoot, pythonExe) {
  const candidates = [];
  if (pythonExe) {
    const pyDir = path.dirname(pythonExe);
    candidates.push(
      path.join(pyDir, 'Lib', 'site-packages'),
      path.join(path.dirname(pyDir), 'lib'),
    );
  }
  if (installRoot) {
    const vendorMeta = path.join(installRoot, 'vendor', 'wechatauto', 'dist-info', 'METADATA');
    const directVer = readDriverVersionFromMetadataFile(vendorMeta);
    if (directVer) return directVer;
    candidates.push(
      path.join(installRoot, 'runtime', 'python', 'Lib', 'site-packages'),
      path.join(installRoot, 'python', 'Lib', 'site-packages'),
    );
  }
  for (const spDir of candidates) {
    try {
      if (!fs.existsSync(spDir)) continue;
      const entries = fs.readdirSync(spDir);
      for (const name of entries) {
        if (/^wechatauto(?:[-_]replica)?-.*\.dist-info$/i.test(name)) {
          const ver = readDriverVersionFromMetadataFile(path.join(spDir, name, 'METADATA'));
          if (ver) return ver;
        }
        if (/^python\d+\.\d+$/i.test(name)) {
          const nestedSp = path.join(spDir, name, 'site-packages');
          if (fs.existsSync(nestedSp)) {
            for (const sub of fs.readdirSync(nestedSp)) {
              if (/^wechatauto(?:[-_]replica)?-.*\.dist-info$/i.test(sub)) {
                const ver = readDriverVersionFromMetadataFile(path.join(nestedSp, sub, 'METADATA'));
                if (ver) return ver;
              }
            }
          }
        }
      }
    } catch {}
  }
  return '';
}

/**
 * 只读检查某个目录是否是有效的 `whale_girl` 或 `Webrige` 安装目录。
 */
export function inspectExternalBridgeDir(rawDir) {
  const clean = String(rawDir || '').trim().replace(/^["']+|["']+$/g, '');
  if (!clean) return null;
  let root = path.resolve(clean);
  try {
    const st = fs.statSync(root);
    if (st.isFile()) {
      root = path.dirname(root);
    } else if (!st.isDirectory()) {
      return null;
    }
  } catch {
    return null;
  }

  const hasBridgeModulesInDir = (dir) => Boolean(
    dir
    && fs.existsSync(path.join(dir, 'engine.py'))
    && (
      fs.existsSync(path.join(dir, '__main__.py'))
      || fs.existsSync(path.join(dir, 'app.py'))
    ),
  );
  const hasBridgeAtRoot = (dir) => Boolean(
    hasBridgeModulesInDir(path.join(dir, 'bridge'))
    || (
      hasBridgeModulesInDir(dir)
      && (
        fs.existsSync(path.join(dir, 'bridge_log.py'))
        || fs.existsSync(path.join(dir, 'config.py'))
      )
    ),
  );

  // 若用户直接填到了 .../bridge 子目录或 .../runtime/python 子目录，自动向上归一到软件根目录
  if (path.basename(root).toLowerCase() === 'bridge' && hasBridgeModulesInDir(root)) {
    root = path.dirname(root);
  } else if (
    path.basename(root).toLowerCase() === 'python'
    && (hasBridgeAtRoot(path.dirname(root)) || hasBridgeAtRoot(path.dirname(path.dirname(root))))
  ) {
    root = hasBridgeAtRoot(path.dirname(root))
      ? path.dirname(root)
      : path.dirname(path.dirname(root));
  }

  let bridgeParentDir = '';
  let bridgePkgDir = '';
  if (hasBridgeModulesInDir(path.join(root, 'bridge'))) {
    bridgeParentDir = root;
    bridgePkgDir = path.join(root, 'bridge');
  } else if (hasBridgeModulesInDir(path.join(root, 'transport-source', 'bridge'))) {
    bridgeParentDir = path.join(root, 'transport-source');
    bridgePkgDir = path.join(root, 'transport-source', 'bridge');
  } else if (
    hasBridgeModulesInDir(root)
    && (fs.existsSync(path.join(root, 'bridge_log.py')) || fs.existsSync(path.join(root, 'config.py')))
  ) {
    bridgeParentDir = root;
    bridgePkgDir = root;
  }
  if (!bridgeParentDir || !bridgePkgDir) return null;

  const isWebrige = Boolean(
    fs.existsSync(path.join(root, 'Webrige.exe'))
    || fs.existsSync(path.join(root, 'webrige.py'))
    || fs.existsSync(path.join(root, 'bridge_entry.py'))
    || fs.existsSync(path.join(root, 'python', 'python.exe'))
    || fs.existsSync(path.join(root, 'python', 'bin', 'python3')),
  );
  const isWhaleGirl = Boolean(
    fs.existsSync(path.join(root, 'WhaleLauncher.exe'))
    || fs.existsSync(path.join(root, 'WhaleGirl.exe'))
    || fs.existsSync(path.join(root, 'runtime', 'python', 'python.exe'))
    || fs.existsSync(path.join(root, 'runtime', 'python', 'bin', 'python3')),
  );

  const pythonCandidates = [
    path.join(root, 'python', 'python.exe'),
    path.join(root, 'runtime', 'python', 'python.exe'),
    path.join(root, 'python', 'bin', 'python3'),
    path.join(root, 'python', 'bin', 'python'),
    path.join(root, 'runtime', 'python', 'bin', 'python3'),
    path.join(root, 'runtime', 'python', 'bin', 'python'),
    path.join(root, '.venv', 'Scripts', 'python.exe'),
    path.join(root, 'venv', 'Scripts', 'python.exe'),
    path.join(root, '.venv', 'bin', 'python3'),
    path.join(root, '.venv', 'bin', 'python'),
  ];
  const pythonExe = pythonCandidates.find(isExecutableFile) || '';
  if (!pythonExe) return null;

  const flavor = isWebrige && !isWhaleGirl
    ? 'webrige'
    : (isWhaleGirl && !isWebrige ? 'whale_girl' : (pythonExe.includes(`${path.sep}runtime${path.sep}`) ? 'whale_girl' : 'webrige'));
  const wechatautoVersion = probeWechatAutoDriverVersion(root, pythonExe);
  const hasBgSender = fs.existsSync(path.join(bridgePkgDir, 'bg_sender.py'));
  const hasStickerMixin = fs.existsSync(path.join(bridgePkgDir, 'sticker_mixin.py'));
  const hasVoiceMixin = fs.existsSync(path.join(bridgePkgDir, 'voice_mixin.py'));

  return {
    ok: true,
    flavor,
    label: flavor === 'webrige' ? 'Webrige' : 'whale_girl',
    installRoot: root,
    bridgeParentDir,
    bridgePkgDir,
    pythonExe,
    wechatautoVersion: wechatautoVersion || '',
    driverVersion: wechatautoVersion || '',
    capabilities: {
      bgSender: hasBgSender,
      stickers: hasStickerMixin,
      voice: hasVoiceMixin,
    },
    id: createHash('sha256').update(`${flavor}:${root}`).digest('hex').slice(0, 10),
  };
}

function queryWindowsUninstallLocations() {
  if (process.platform !== 'win32') return [];
  const found = [];
  const regRoots = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  for (const base of regRoots) {
    try {
      const exactKey = `${base}\\${WEBRIGE_INNO_APP_ID}`;
      const out = execFileSync('reg', ['query', exactKey, '/v', 'InstallLocation'], {
        encoding: 'utf8',
        timeout: 1200,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const m = /InstallLocation\s+REG_SZ\s+(.+)/i.exec(out);
      if (m?.[1]?.trim()) found.push(m[1].trim());
    } catch {}
  }
  return found;
}

/**
 * 扫描本机已安装的 `whale_girl` / `Webrige` 目录列表。
 */
export function detectExternalWechatBridges({
  customDir = '',
  preferredFlavor = 'auto',
  extraSearchDirs = [],
  includeSystemScan = true,
} = {}) {
  const rawCandidates = [];
  const seenResolved = new Set();
  const pushCandidate = (p) => {
    const s = String(p || '').trim();
    if (!s) return;
    rawCandidates.push(s);
  };

  if (customDir) pushCandidate(customDir);
  for (const d of (Array.isArray(extraSearchDirs) ? extraSearchDirs : [])) pushCandidate(d);

  if (includeSystemScan) {
    const home = os.homedir();
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

    for (const regDir of queryWindowsUninstallLocations()) pushCandidate(regDir);

    const standardParents = [
      path.join(localAppData, 'Programs'),
      localAppData,
      programFiles,
      programFilesX86,
      home,
      path.join(home, 'Desktop'),
      path.join(home, 'Downloads'),
      path.join(home, 'Documents'),
    ];
    const directNames = ['Webrige', 'webrige', 'whale-girl', 'whale_girl', 'WhaleGirl', 'whale-girl-win'];
    for (const parent of standardParents) {
      for (const dn of directNames) {
        pushCandidate(path.join(parent, dn));
      }
      try {
        if (fs.existsSync(parent)) {
          for (const entry of fs.readdirSync(parent)) {
            if (/^(?:whale[-_]?girl|webrige)/i.test(entry)) {
              pushCandidate(path.join(parent, entry));
            }
          }
        }
      } catch {}
    }

    if (process.platform === 'win32') {
      for (const drive of ['C:', 'D:', 'E:', 'F:', 'G:']) {
        const driveRoot = `${drive}\\`;
        try {
          if (!fs.existsSync(driveRoot)) continue;
          for (const entry of fs.readdirSync(driveRoot)) {
            if (/^(?:whale[-_]?girl|webrige)/i.test(entry)) {
              pushCandidate(path.join(driveRoot, entry));
            }
          }
          for (const sub of ['Programs', 'Tools', 'Softwares', 'AI']) {
            const subDir = path.join(driveRoot, sub);
            if (!fs.existsSync(subDir)) continue;
            for (const entry of fs.readdirSync(subDir)) {
              if (/^(?:whale[-_]?girl|webrige)/i.test(entry)) {
                pushCandidate(path.join(subDir, entry));
              }
            }
          }
        } catch {}
      }
    }
  }

  const detected = [];
  const normalizedCustom = customDir ? path.resolve(String(customDir).trim()) : '';
  for (const cand of rawCandidates) {
    const info = inspectExternalBridgeDir(cand);
    if (!info) continue;
    const realKey = info.installRoot.toLowerCase();
    if (seenResolved.has(realKey)) continue;
    seenResolved.add(realKey);
    info.isCustomMatch = Boolean(
      normalizedCustom && (info.installRoot === normalizedCustom || normalizedCustom.startsWith(info.installRoot + path.sep)),
    );
    detected.push(info);
  }

  detected.sort((a, b) => {
    if (a.isCustomMatch !== b.isCustomMatch) return a.isCustomMatch ? -1 : 1;
    if (preferredFlavor && preferredFlavor !== 'auto') {
      const aPref = a.flavor === preferredFlavor;
      const bPref = b.flavor === preferredFlavor;
      if (aPref !== bPref) return aPref ? -1 : 1;
    }
    const verCmp = compareSemverLike(b.wechatautoVersion, a.wechatautoVersion);
    if (verCmp !== 0) return verCmp;
    if (a.flavor !== b.flavor) return a.flavor === 'webrige' ? -1 : 1;
    return a.installRoot.localeCompare(b.installRoot);
  });

  return detected;
}

/**
 * 生成 100% 净室的哈基米托管引导脚本：
 * - 不触碰用户原安装目录，把配置与日志全部重定向到哈基米 `<STATE_DIR>/whale-bridge-managed/`；
 * - 即使托管的是 `Webrige` 安装目录，也直接拉起其完整 `bridge` 包并保持 `WEBRIGE_UIA_ONLY = False`（解锁零焦点后台发送、表情包与提醒能力）；
 * - 启动轻量级辅助轮询线程对接哈基米 `/api/wechat/whale/bridge-actions/{due,ack}`，支持 `wechat_send_file` 发送任意文档/图片及异步 `wechat_pat` 拍一拍。
 */
export function buildHakimiBridgeBootstrapPy() {
  return `#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""AGY Hakimi Clean-Room Managed Bootstrap for External WeChat 4.x Bridge."""
import builtins
import importlib
import inspect
import io
import json
import os
import sys
import threading
import time
import urllib.request

def _detect_top_level_layout(bridge_pkg, bridge_parent):
    if os.path.isfile(os.path.join(bridge_pkg, "bridge_log.py")):
        return True
    if os.path.normcase(os.path.abspath(bridge_pkg)) == os.path.normcase(os.path.abspath(bridge_parent)):
        return True
    if not os.path.isfile(os.path.join(bridge_pkg, "__init__.py")):
        return True
    for fname in ("app.py", "engine.py"):
        fpath = os.path.join(bridge_pkg, fname)
        if os.path.isfile(fpath):
            try:
                with open(fpath, "r", encoding="utf-8", errors="ignore") as fh:
                    head = fh.read(4096)
                if ("import engine as G" in head or "import bridge_log" in head) and "import bridge." not in head:
                    return True
            except Exception:
                pass
    return False

def _call_configure_compat(fn, managed_root, cfg_path, managed_cfg, prefer_path=False):
    if not callable(fn):
        return
    params = []
    try:
        params = list(inspect.signature(fn).parameters.values())
    except Exception:
        params = []
    second_name = params[1].name.lower() if len(params) >= 2 else (params[0].name.lower() if len(params) == 1 else "")
    wants_path = bool(prefer_path or ("path" in second_name) or ("file" in second_name))
    candidates = (cfg_path, managed_cfg) if wants_path else (managed_cfg, cfg_path)
    last_err = None
    for arg in candidates:
        try:
            if len(params) == 1:
                return fn(arg)
            return fn(managed_root, arg)
        except (TypeError, ValueError, OSError, AttributeError) as exc:
            last_err = exc
    if last_err is not None:
        raise last_err

def _call_log_configure_compat(blog, log_file, boot_log="", level=None):
    fn = getattr(blog, "configure", None)
    if not callable(fn):
        return
    try:
        sig = inspect.signature(fn)
        params = sig.parameters
        has_varkw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
        kwargs = {}
        if ("boot_log" in params or has_varkw) and boot_log:
            kwargs["boot_log"] = boot_log
        if ("level" in params or has_varkw) and level:
            kwargs["level"] = level
        if "log_file" in params:
            p_lf = params["log_file"]
            if p_lf.kind == inspect.Parameter.POSITIONAL_ONLY:
                return fn(log_file, **kwargs)
            kwargs["log_file"] = log_file
            return fn(**kwargs)
        return fn(log_file, **kwargs) if kwargs else fn(log_file)
    except (TypeError, ValueError):
        return fn(log_file)

_UIA_SEARCH_TLS = threading.local()

class _SharedDbView:
    def __init__(self, inner):
        self._inner = inner
    def search_contact(self, kw, *args, **kwargs):
        fn = getattr(self._inner, "search_contact", None)
        return fn(kw, *args, **kwargs) if callable(fn) else []
    def close(self):
        return None
    def __enter__(self):
        return self
    def __exit__(self, exc_type, exc, tb):
        return False
    def __getattr__(self, name):
        return getattr(self._inner, name)

class _EmptyDbView:
    def search_contact(self, _kw, *_args, **_kwargs):
        return []
    def close(self):
        return None
    def __enter__(self):
        return self
    def __exit__(self, exc_type, exc, tb):
        return False

def _resolve_live_runtime_db(bengine, uia_self=None):
    for owner in (uia_self,):
        if owner is None:
            continue
        for attr in ("db", "_db", "wechat_db"):
            cand = getattr(owner, attr, None)
            if cand is not None and callable(getattr(cand, "search_contact", None)):
                return cand
    g = getattr(bengine, "G", None) or bengine
    rt = getattr(g, "RUNTIME", None) if g is not None else None
    for owner in (rt, g, bengine):
        if owner is None:
            continue
        for attr in ("db", "_db", "wechat_db", "DB"):
            cand = getattr(owner, attr, None)
            if cand is not None and callable(getattr(cand, "search_contact", None)):
                return cand
    return None

def _fallback_pick_contact_keyword(hits, raw_kw):
    for hit in (hits or ()):
        if isinstance(hit, dict):
            for k in ("remark", "nickname", "alias", "display_name", "name", "username", "wxid"):
                val = str(hit.get(k) or "").strip()
                if val:
                    return val
        else:
            for k in ("remark", "nickname", "alias", "display_name", "name", "username", "wxid"):
                val = str(getattr(hit, k, "") or "").strip()
                if val:
                    return val
    return raw_kw

def _install_uia_search_db_reuse_patch(bengine):
    try:
        db_mod = importlib.import_module("wechatauto.db")
    except Exception:
        db_mod = None
    try:
        uia_mod = importlib.import_module("wechatauto.uia_driver")
    except Exception:
        uia_mod = None

    if db_mod is not None:
        orig_db_cls = getattr(db_mod, "WeChatDB", None)
        if isinstance(orig_db_cls, type) and not getattr(orig_db_cls, "_hakimi_db_patched", False):
            orig_new = orig_db_cls.__new__
            def _fast_db_new(cls, *args, **kwargs):
                if cls is orig_db_cls and not args and not kwargs and getattr(_UIA_SEARCH_TLS, "active", False):
                    shared_view = getattr(_UIA_SEARCH_TLS, "shared_db", None)
                    return shared_view if shared_view is not None else _EmptyDbView()
                if orig_new is object.__new__:
                    return orig_new(cls)
                return orig_new(cls, *args, **kwargs)
            orig_db_cls.__new__ = staticmethod(_fast_db_new)
            setattr(orig_db_cls, "_hakimi_db_patched", True)
        elif callable(orig_db_cls) and not isinstance(orig_db_cls, type) and not getattr(orig_db_cls, "_hakimi_db_patched", False):
            def _fast_db_factory(*args, **kwargs):
                if not args and not kwargs and getattr(_UIA_SEARCH_TLS, "active", False):
                    shared_view = getattr(_UIA_SEARCH_TLS, "shared_db", None)
                    return shared_view if shared_view is not None else _EmptyDbView()
                return orig_db_cls(*args, **kwargs)
            setattr(_fast_db_factory, "_hakimi_db_patched", True)
            setattr(db_mod, "WeChatDB", _fast_db_factory)
            if uia_mod is not None and getattr(uia_mod, "WeChatDB", None) is orig_db_cls:
                setattr(uia_mod, "WeChatDB", _fast_db_factory)

    uia_cls = getattr(uia_mod, "WeChatUIA", None) if uia_mod is not None else None
    if uia_cls is None or getattr(uia_cls, "_hakimi_resolve_kw_patched", False):
        return
    raw_desc = inspect.getattr_static(uia_cls, "_resolve_search_keyword", None)
    if raw_desc is None:
        return

    def _invoke_with_shared_db(uia_self, call_orig, kw_arg):
        live_db = _resolve_live_runtime_db(bengine, uia_self)
        prev_active = getattr(_UIA_SEARCH_TLS, "active", False)
        prev_shared = getattr(_UIA_SEARCH_TLS, "shared_db", None)
        _UIA_SEARCH_TLS.active = True
        _UIA_SEARCH_TLS.shared_db = _SharedDbView(live_db) if live_db is not None else None
        try:
            return call_orig()
        except Exception:
            if live_db is not None:
                try:
                    return _fallback_pick_contact_keyword(live_db.search_contact(kw_arg), kw_arg)
                except Exception:
                    pass
            return kw_arg
        finally:
            _UIA_SEARCH_TLS.active = prev_active
            _UIA_SEARCH_TLS.shared_db = prev_shared

    if isinstance(raw_desc, staticmethod):
        orig_fn = raw_desc.__func__
        def _patched_static(keyword, *args, **kwargs):
            return _invoke_with_shared_db(None, lambda: orig_fn(keyword, *args, **kwargs), keyword)
        setattr(uia_cls, "_resolve_search_keyword", staticmethod(_patched_static))
    elif isinstance(raw_desc, classmethod):
        orig_fn = raw_desc.__func__
        def _patched_cls(cls, keyword, *args, **kwargs):
            return _invoke_with_shared_db(None, lambda: orig_fn(cls, keyword, *args, **kwargs), keyword)
        setattr(uia_cls, "_resolve_search_keyword", classmethod(_patched_cls))
    elif callable(raw_desc):
        orig_fn = raw_desc
        def _patched_method(self, keyword, *args, **kwargs):
            return _invoke_with_shared_db(self, lambda: orig_fn(self, keyword, *args, **kwargs), keyword)
        setattr(uia_cls, "_resolve_search_keyword", _patched_method)
    setattr(uia_cls, "_hakimi_resolve_kw_patched", True)

def _call_reload_config_compat(bengine, cfg_path, managed_cfg):
    fn = getattr(bengine, "reload_config", None)
    if not callable(fn):
        return
    sig_params = {}
    try:
        sig_params = inspect.signature(fn).parameters
    except Exception:
        sig_params = {}

    def _invoke():
        if "config" in sig_params:
            p_path = sig_params.get("path")
            if p_path is not None and p_path.kind == inspect.Parameter.POSITIONAL_ONLY:
                return fn(cfg_path, config=managed_cfg)
            if p_path is not None:
                return fn(path=cfg_path, config=managed_cfg)
            return fn(config=managed_cfg)
        has_varkw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig_params.values())
        if has_varkw and "path" in sig_params:
            return fn(cfg_path, config=managed_cfg)
        if len(sig_params) == 1:
            only_p = next(iter(sig_params.values()))
            if "path" in only_p.name.lower() or "file" in only_p.name.lower():
                return fn(cfg_path)
        return fn(managed_cfg)

    # 仅在引导期抑制因安装目录默认快照与托管配置不一致而误触发的 os._exit(7) 自重启退出；
    # 若快照字段残留旧值触发了 exit(7) 提前 return，自动同步快照字典并重跑一次使其完整应用托管配置。
    orig_os_exit = os._exit
    exit7_triggered = {"hit": False}

    def _guarded_os_exit(code=0):
        if code == 7:
            exit7_triggered["hit"] = True
            return
        orig_os_exit(code)

    os._exit = _guarded_os_exit
    try:
        try:
            _invoke()
        except SystemExit as se:
            if getattr(se, "code", None) != 7:
                raise
            exit7_triggered["hit"] = True
        if exit7_triggered["hit"] and isinstance(managed_cfg, dict):
            for attr_name, attr_val in list(vars(bengine).items()):
                if isinstance(attr_val, dict) and ("SNAPSHOT" in attr_name.upper() or "CFG" in attr_name.upper() or "CONFIG" in attr_name.upper()):
                    try:
                        setattr(bengine, attr_name, dict(managed_cfg))
                    except Exception:
                        pass
            exit7_triggered["hit"] = False
            try:
                _invoke()
            except SystemExit as se2:
                if getattr(se2, "code", None) != 7:
                    raise
    finally:
        os._exit = orig_os_exit

def _bootstrap():
    import pathlib as _pathlib
    install_root = os.environ.get("HAKIMI_INSTALL_ROOT", "").strip()
    bridge_parent = os.environ.get("HAKIMI_BRIDGE_PARENT", "").strip() or install_root
    bridge_pkg = os.environ.get("HAKIMI_BRIDGE_PKG", "").strip() or os.path.join(bridge_parent, "bridge")
    managed_root = os.environ.get("HAKIMI_MANAGED_ROOT", "").strip()
    bot_url = os.environ.get("WHALE_BOT_URL", "").strip()
    bot_token = os.environ.get("WHALE_BOT_TOKEN", "").strip()
    bg_send_on = os.environ.get("HAKIMI_BG_SEND", "1").strip() != "0"

    if not bridge_parent or not managed_root:
        sys.stderr.write("[hakimi-boot] missing HAKIMI_BRIDGE_PARENT or HAKIMI_MANAGED_ROOT\\n")
        sys.exit(2)

    if not os.path.isdir(bridge_pkg) and os.path.isfile(os.path.join(bridge_parent, "engine.py")):
        bridge_pkg = bridge_parent

    for p in (install_root, bridge_parent, bridge_pkg):
        if p and os.path.isdir(p):
            while p in sys.path:
                sys.path.remove(p)
            sys.path.insert(0, p)
    examples_dir = os.path.join(install_root, "examples")
    if os.path.isdir(examples_dir) and examples_dir not in sys.path:
        sys.path.append(examples_dir)
    vendor_dir = os.path.join(install_root, "vendor")
    if os.path.isdir(vendor_dir) and vendor_dir not in sys.path:
        sys.path.insert(0, vendor_dir)
        if bridge_pkg in sys.path:
            sys.path.remove(bridge_pkg)
            sys.path.insert(0, bridge_pkg)

    data_dir = os.path.join(managed_root, "data")
    os.makedirs(data_dir, exist_ok=True)
    cfg_path = os.path.join(data_dir, "config.json")
    with open(cfg_path, "r", encoding="utf-8") as f:
        managed_cfg = json.load(f)

    use_top_level = _detect_top_level_layout(bridge_pkg, bridge_parent)

    managed_log_file = os.path.join(data_dir, "bridge.log")
    managed_boot_log = os.path.join(data_dir, "bridge-boot.log")
    _orig_builtin_open = builtins.open
    _orig_io_open = io.open
    _orig_path_open = _pathlib.Path.open
    _orig_getmtime = os.path.getmtime
    _install_cfg_paths = set()
    for _rc in (install_root, bridge_parent, bridge_pkg):
        if _rc:
            for _cand in (os.path.join(_rc, "data", "config.json"), os.path.join(_rc, "config.json")):
                _install_cfg_paths.add(os.path.normcase(os.path.abspath(_cand)))
                _install_cfg_paths.add(os.path.normcase(os.path.realpath(_cand)))

    def _is_install_cfg_path(target):
        try:
            fspath = os.fspath(target)
            if isinstance(fspath, str):
                norm_abs = os.path.normcase(os.path.abspath(fspath))
                norm_real = os.path.normcase(os.path.realpath(fspath))
                return norm_abs in _install_cfg_paths or norm_real in _install_cfg_paths
        except Exception:
            pass
        return False

    def _is_install_cfg_read(target, mode):
        if not isinstance(mode, str) or "r" not in mode or any(c in mode for c in ("+", "w", "a", "x")):
            return False
        return _is_install_cfg_path(target)

    def _redirect_install_cfg_open(file, mode="r", *args, **kwargs):
        if _is_install_cfg_read(file, mode):
            return _orig_io_open(cfg_path, mode, *args, **kwargs)
        return _orig_io_open(file, mode, *args, **kwargs)

    def _redirect_path_open(self_path, mode="r", *args, **kwargs):
        if _is_install_cfg_read(self_path, mode):
            return _orig_io_open(cfg_path, mode, *args, **kwargs)
        return _orig_path_open(self_path, mode, *args, **kwargs)

    def _redirect_install_cfg_getmtime(target):
        if _is_install_cfg_path(target):
            return _orig_getmtime(cfg_path)
        return _orig_getmtime(target)

    # 先导入并初始化 config 与 log/bridge_log，再在只读配置与 mtime/日志重定向保护下导入 engine 与 app：
    # 确保 import engine 首次读取的快照与日志目标 100% 指向托管目录，绝不触碰原安装目录。
    builtins.open = _redirect_install_cfg_open
    io.open = _redirect_install_cfg_open
    _pathlib.Path.open = _redirect_path_open
    os.path.getmtime = _redirect_install_cfg_getmtime
    blog = None
    _orig_blog_configure = None
    _captured_log_level = {"value": None}
    try:
        if use_top_level:
            bcfg = importlib.import_module("config")
            log_mod_name = "bridge_log" if os.path.isfile(os.path.join(bridge_pkg, "bridge_log.py")) else "log"
            blog = importlib.import_module(log_mod_name)
            sys.modules.setdefault("bridge.config", bcfg)
            sys.modules.setdefault("bridge.log", blog)
            sys.modules.setdefault("bridge_log", blog)
        else:
            bcfg = importlib.import_module("bridge.config")
            try:
                blog = importlib.import_module("bridge.log")
            except ModuleNotFoundError:
                blog = importlib.import_module("bridge.bridge_log") if os.path.isfile(os.path.join(bridge_pkg, "bridge_log.py")) else importlib.import_module("bridge_log")
            sys.modules.setdefault("config", bcfg)
            sys.modules.setdefault("bridge_log", blog)

        bcfg.ROOT = managed_root
        if hasattr(bcfg, "CONFIG_PATH"):
            bcfg.CONFIG_PATH = cfg_path
        if hasattr(bcfg, "DATA_DIR"):
            bcfg.DATA_DIR = data_dir
        _call_configure_compat(getattr(bcfg, "configure", None), managed_root, cfg_path, managed_cfg, prefer_path=use_top_level)
        if hasattr(blog, "configure"):
            _call_log_configure_compat(blog, managed_log_file, boot_log=managed_boot_log)
            _orig_blog_configure = blog.configure
            def _guarded_blog_configure(*_a, **_kw):
                lvl = _kw.get("level") if "level" in _kw else (_a[2] if len(_a) >= 3 else None)
                if lvl:
                    _captured_log_level["value"] = lvl
                setattr(blog, "configure", _orig_blog_configure)
                try:
                    return _call_log_configure_compat(blog, managed_log_file, boot_log=managed_boot_log, level=lvl)
                finally:
                    setattr(blog, "configure", _guarded_blog_configure)
            setattr(blog, "configure", _guarded_blog_configure)

        if use_top_level:
            bengine = importlib.import_module("engine")
            bapp = importlib.import_module("app")
            sys.modules.setdefault("bridge.engine", bengine)
            sys.modules.setdefault("bridge.app", bapp)
        else:
            bengine = importlib.import_module("bridge.engine")
            bapp = importlib.import_module("bridge.app")
            sys.modules.setdefault("engine", bengine)
            sys.modules.setdefault("app", bapp)
    finally:
        builtins.open = _orig_builtin_open
        io.open = _orig_io_open
        _pathlib.Path.open = _orig_path_open
        os.path.getmtime = _orig_getmtime
        if blog is not None and _orig_blog_configure is not None:
            setattr(blog, "configure", _orig_blog_configure)

    # import engine 顶层代码会把 config.CONFIG_PATH、bridge_log 路径与 CONFIG_MTIME_AT_START 重置回安装目录；
    # 导入完成后必须全量同步回托管目录，彻底阻断 loop_mixin.config_watch 误读安装目录配置导致的每 ~20s os._exit(7) 死循环。
    target_g = getattr(bengine, "G", None) or bengine
    bcfg.ROOT = managed_root
    if hasattr(bcfg, "CONFIG_PATH"):
        bcfg.CONFIG_PATH = cfg_path
    if hasattr(bcfg, "DATA_DIR"):
        bcfg.DATA_DIR = data_dir
    _call_configure_compat(getattr(bcfg, "configure", None), managed_root, cfg_path, managed_cfg, prefer_path=use_top_level)

    for _mod_obj in (bengine, target_g):
        if _mod_obj is None:
            continue
        setattr(_mod_obj, "ROOT", managed_root)
        setattr(_mod_obj, "CONFIG_PATH", cfg_path)
        if hasattr(_mod_obj, "DATA_DIR"):
            setattr(_mod_obj, "DATA_DIR", data_dir)
        if hasattr(_mod_obj, "LOG_FILE"):
            setattr(_mod_obj, "LOG_FILE", managed_log_file)
        for _log_attr, _fname in (
            ("BOOT_LOG", "bridge-boot.log"),
            ("BOOT_LOG_FILE", "bridge-boot.log"),
            ("CRASH_LOG", "bridge-crash.log"),
            ("CRASH_LOG_FILE", "bridge-crash.log"),
            ("HANG_LOG", "bridge-hang.log"),
            ("HANG_LOG_FILE", "bridge-hang.log"),
        ):
            if hasattr(_mod_obj, _log_attr) and isinstance(getattr(_mod_obj, _log_attr), str):
                setattr(_mod_obj, _log_attr, os.path.join(data_dir, _fname))

    _eff_log_level = _captured_log_level["value"] or getattr(bengine, "LOG_LEVEL", None) or getattr(target_g, "LOG_LEVEL", None)
    _call_log_configure_compat(blog, managed_log_file, boot_log=managed_boot_log, level=_eff_log_level)

    setattr(target_g, "WEBRIGE_UIA_ONLY", not bg_send_on)
    if target_g is not bengine and hasattr(bengine, "WEBRIGE_UIA_ONLY"):
        setattr(bengine, "WEBRIGE_UIA_ONLY", not bg_send_on)
    _call_reload_config_compat(bengine, cfg_path, managed_cfg)

    bcfg.ROOT = managed_root
    if hasattr(bcfg, "CONFIG_PATH"):
        bcfg.CONFIG_PATH = cfg_path
    bengine.CONFIG_PATH = cfg_path
    if target_g is not bengine:
        setattr(target_g, "CONFIG_PATH", cfg_path)
    try:
        _managed_mtime = os.path.getmtime(cfg_path)
        for _mt_obj in (bengine, target_g, bcfg):
            if _mt_obj is not None and hasattr(_mt_obj, "CONFIG_MTIME_AT_START"):
                setattr(_mt_obj, "CONFIG_MTIME_AT_START", _managed_mtime)
    except OSError:
        pass

    _install_uia_search_db_reuse_patch(bengine)

    base_api = bot_url.split("/webhook/wechat")[0].rstrip("/") if "/webhook/wechat" in bot_url else ""
    if base_api:
        t = threading.Thread(
            target=_aux_action_poller,
            args=(base_api, bot_token, bengine),
            name="hakimi-aux-outbox",
            daemon=True,
        )
        t.start()

    bapp.main()

def _http_json(url, token, payload=None):
    headers = {
        "x-whale-bridge": "1",
        "accept": "application/json",
    }
    if token:
        headers["x-bot-token"] = token
    data = None
    method = "GET"
    if payload is not None:
        method = "POST"
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["content-type"] = "application/json; charset=utf-8"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=15) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
        return json.loads(raw) if raw.strip() else {}

def _aux_action_poller(base_api, token, bengine):
    due_url = base_api + "/api/wechat/whale/bridge-actions/due"
    ack_url = base_api + "/api/wechat/whale/bridge-actions/ack"
    active_until = time.monotonic() + 30.0
    while True:
        time.sleep(0.35 if time.monotonic() < active_until else 2.0)
        try:
            g = getattr(bengine, "G", None) or bengine
            rt = getattr(g, "RUNTIME", None) if g is not None else None
            if rt is None:
                continue
            res = _http_json(due_url, token, None)
            items = res.get("items") if isinstance(res, dict) else None
            if not items:
                continue
            active_until = time.monotonic() + 30.0
            ui_lock = getattr(g, "UI_LOCK", None)
            for item in items:
                act_id = str(item.get("id") or "").strip()
                kind = str(item.get("kind") or "").strip()
                chat = str(item.get("chat") or "").strip()
                wxid = str(item.get("chatUsername") or "").strip()
                if not act_id:
                    continue
                ok = False
                err_msg = ""
                try:
                    if kind == "send_file":
                        fpath = str(item.get("path") or "").strip()
                        if not fpath or not os.path.isfile(fpath):
                            raise RuntimeError("file_not_found")
                        gui = getattr(rt, "gui", None)
                        if gui is None or not hasattr(gui, "send_file"):
                            raise RuntimeError("gui_send_file_unavailable")
                        who = chat or wxid
                        if ui_lock is not None:
                            with ui_lock:
                                sent_res = gui.send_file(fpath, who) if who else gui.send_file(fpath)
                        else:
                            sent_res = gui.send_file(fpath, who) if who else gui.send_file(fpath)
                        ok = bool(sent_res is not False)
                        if not ok:
                            err_msg = "send_file_returned_false"
                    elif kind == "pat":
                        pat_id = str(item.get("patId") or act_id).strip()
                        if hasattr(rt, "send_pat"):
                            ok = bool(rt.send_pat(chat or wxid, wxid, pat_id))
                            if not ok:
                                err_msg = "send_pat_returned_false"
                        else:
                            err_msg = "send_pat_unavailable"
                    else:
                        err_msg = "unknown_action_kind"
                except Exception as exc:
                    ok = False
                    err_msg = str(exc)[:180]
                try:
                    _http_json(ack_url, token, {"id": act_id, "ok": ok, "error": err_msg})
                except Exception:
                    pass
        except Exception:
            pass

if __name__ == "__main__":
    _bootstrap()
`;
}

export function createWhaleBridgeLauncher({
  stateDir,
  getWhaleConfig = () => ({}),
  getWechatConfig = () => ({}),
  getOwnerWxids = () => [],
  getBotEndpointUrl = () => '',
  redactText = (s) => String(s || ''),
  extraSearchDirs = [],
  includeSystemScan = true,
  spawnImpl = spawn,
  log = () => {},
} = {}) {
  const managedRoot = path.resolve(stateDir, 'whale-bridge-managed');
  const managedDataDir = path.join(managedRoot, 'data');
  const managedConfigFile = path.join(managedDataDir, 'config.json');
  const stickerOutboxDir = path.join(managedRoot, 'stickers-outbox');
  const fileOutboxDir = path.join(managedRoot, 'files-outbox');
  const bootScriptPath = path.join(managedRoot, 'hakimi_bridge_boot.py');

  let child = null;
  let desiredRunning = false;
  let stoppingPromise = null;
  let restartTimer = null;
  let crashTimestamps = [];
  let activeInstall = null;
  let status = {
    running: false,
    pid: null,
    startedAt: null,
    lastExitAt: null,
    lastExitCode: null,
    lastSignal: null,
    lastError: '',
    restartCount: 0,
    wechatRestartRecoveries: 0,
  };
  const logRing = [];

  function pushLog(stream, line) {
    const clean = redactText(String(line ?? '').replace(/\r$/, '')).slice(0, 800);
    if (!clean.trim()) return;
    logRing.push({
      ts: Date.now(),
      stream,
      text: clean,
    });
    if (logRing.length > MAX_LOG_LINES) {
      logRing.splice(0, logRing.length - MAX_LOG_LINES);
    }
  }

  function clearRestartTimer() {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  }

  function ensureManagedDirs() {
    fs.mkdirSync(managedDataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(stickerOutboxDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(fileOutboxDir, { recursive: true, mode: 0o700 });
  }

  function readManagedLauncherCfg() {
    const wCfg = getWhaleConfig() || {};
    return normalizeWhaleManagedLauncherConfig(wCfg.managedLauncher);
  }

  function detectInstallations({ customDir = '' } = {}) {
    const mCfg = readManagedLauncherCfg();
    const effCustom = String(customDir || mCfg.installDir || '').trim();
    return detectExternalWechatBridges({
      customDir: effCustom,
      preferredFlavor: mCfg.preferredFlavor,
      extraSearchDirs,
      includeSystemScan,
    });
  }

  function writeManagedBridgeFiles(selectedInstall, wCfg, mCfg) {
    ensureManagedDirs();
    const wxCfg = getWechatConfig() || {};
    const selfName = String(wxCfg.selfName || '微信哈基米').trim() || '微信哈基米';
    const ownerWxids = (Array.isArray(getOwnerWxids()) ? getOwnerWxids() : [])
      .map((x) => String(x || '').trim())
      .filter(Boolean);

    const bridgeCfgPayload = {
      gateway: {
        wechat: {
          enabled: true,
          inboundToken: String(wCfg.inboundToken || ''),
        },
      },
      persona: {
        name: selfName,
        aliases: [selfName],
        master: {
          wxids: ownerWxids,
        },
      },
      wechat: {
        account: mCfg.account || '',
        dbDir: mCfg.dbDir || '',
        accountGuard: Boolean(mCfg.account),
        backgroundSend: mCfg.backgroundSend !== false,
        bgSend: {
          enabled: mCfg.backgroundSend !== false,
          fallback: true,
        },
        keyboardFallback: true,
        pipelineWorkers: 4,
        lowBatteryPercent: 0,
      },
      chat: {
        messageSettleMs: 380,
        groupMaxBatchWaitMs: 1800,
      },
      care: {
        enabled: true,
        quietAfterMinutes: 20,
      },
      features: {
        stickers: mCfg.stickersEnabled !== false,
        pat: true,
        vision: true,
      },
      vision: {
        enabled: true,
      },
      sticker: {
        dir: stickerOutboxDir,
        collectReceived: false,
      },
      voice: {
        enabled: mCfg.voiceEnabled !== false,
      },
    };

    fs.writeFileSync(managedConfigFile, `${JSON.stringify(bridgeCfgPayload, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.writeFileSync(bootScriptPath, buildHakimiBridgeBootstrapPy(), {
      encoding: 'utf8',
      mode: 0o700,
    });
    return { managedConfigFile, bootScriptPath, selectedInstall };
  }

  function attachStreamLines(readable, streamName) {
    if (!readable) return;
    let buf = '';
    readable.setEncoding?.('utf8');
    readable.on('data', (chunk) => {
      buf += String(chunk);
      const parts = buf.split(/\n/);
      buf = parts.pop() ?? '';
      for (const line of parts) pushLog(streamName, line);
    });
    readable.on('end', () => {
      if (buf) {
        pushLog(streamName, buf);
        buf = '';
      }
    });
  }

  async function start({ manual = false, consolePort = 3120 } = {}) {
    clearRestartTimer();
    const wCfg = getWhaleConfig() || {};
    const mCfg = readManagedLauncherCfg();

    if (!wCfg.enabled) {
      status.lastError = '请先勾选启用「微信 4.x / Docker Webhook 兼容网关」后再启动托管桥';
      return { ok: false, error: status.lastError, status: getStatus() };
    }
    if (!wCfg.inboundToken || String(wCfg.inboundToken).length < 12) {
      status.lastError = '网关尚未生成有效桥接鉴权令牌（inboundToken），请先保存一次网关配置';
      return { ok: false, error: status.lastError, status: getStatus() };
    }
    if (child && status.running) {
      return { ok: true, alreadyRunning: true, status: getStatus() };
    }

    const candidates = detectInstallations();
    if (mCfg.installDir && !candidates.some((c) => c.isCustomMatch)) {
      const inspected = inspectExternalBridgeDir(mCfg.installDir);
      if (!inspected) {
        status.lastError = `指定的安装目录无效（未找到内置 Python 与 bridge 模块）：${mCfg.installDir}`;
        return { ok: false, error: status.lastError, status: getStatus() };
      }
      candidates.unshift(inspected);
    }
    const chosen = candidates[0] || null;
    if (!chosen) {
      status.lastError = '未在本机自动探测到 whale_girl 或 Webrige 安装目录，请先安装其中任意一款软件或手动填入其目录路径';
      return { ok: false, error: status.lastError, status: getStatus() };
    }

    const botUrl = String(getBotEndpointUrl({ consolePort }) || '').trim();
    if (!botUrl) {
      status.lastError = '无法解析本机 WHALE_BOT_URL 接入地址';
      return { ok: false, error: status.lastError, status: getStatus() };
    }

    if (manual) crashTimestamps = [];
    desiredRunning = true;
    activeInstall = chosen;
    writeManagedBridgeFiles(chosen, wCfg, mCfg);

    let proc;
    try {
      proc = spawnImpl(chosen.pythonExe, ['-u', bootScriptPath], {
        cwd: managedRoot,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUTF8: '1',
          WHALE_BOT_URL: botUrl,
          WHALE_BOT_TOKEN: String(wCfg.inboundToken),
          WHALE_DATA_HOME: managedDataDir,
          WHALE_ROOT: managedRoot,
          WHALE_CONFIG_PATH: managedConfigFile,
          WHALE_CONTROL_STDIN: '1',
          HAKIMI_INSTALL_ROOT: chosen.installRoot,
          HAKIMI_BRIDGE_PARENT: chosen.bridgeParentDir,
          HAKIMI_BRIDGE_PKG: chosen.bridgePkgDir,
          HAKIMI_MANAGED_ROOT: managedRoot,
          HAKIMI_BG_SEND: mCfg.backgroundSend !== false ? '1' : '0',
        },
      });
    } catch (err) {
      status.running = false;
      status.pid = null;
      status.lastError = `启动外部微信 4.x 桥失败: ${err?.message ?? err}`;
      pushLog('sys', status.lastError);
      log(`[whale-launcher] ${status.lastError}`);
      return { ok: false, error: status.lastError, status: getStatus() };
    }

    child = proc;
    status.running = true;
    status.pid = proc.pid ?? null;
    status.startedAt = Date.now();
    status.lastError = '';
    const verNote = chosen.wechatautoVersion ? ` · wechatauto ${chosen.wechatautoVersion}` : '';
    pushLog('sys', `已托管拉起 ${chosen.label} 微信 4.x 桥 (PID=${proc.pid ?? '?'}${verNote}) -> ${botUrl}`);
    log(`[whale-launcher] 已后台托管拉起 ${chosen.label} (PID=${proc.pid ?? '?'}${verNote}, dir=${chosen.installRoot})`);

    attachStreamLines(proc.stdout, 'out');
    attachStreamLines(proc.stderr, 'err');

    proc.on('error', (err) => {
      status.lastError = `进程运行错误: ${err?.message ?? err}`;
      pushLog('err', status.lastError);
      log(`[whale-launcher] ${status.lastError}`);
    });

    proc.on('exit', (code, signal) => {
      if (child === proc) child = null;
      status.running = false;
      status.pid = null;
      status.lastExitAt = Date.now();
      status.lastExitCode = code;
      status.lastSignal = signal || null;
      pushLog('sys', `外部微信 4.x 桥已退出 (code=${code ?? 'null'}, signal=${signal ?? 'none'})`);

      const latestWhaleCfg = getWhaleConfig() || {};
      const latestManagedCfg = readManagedLauncherCfg();
      if (!desiredRunning || !latestWhaleCfg.enabled || latestManagedCfg.autoRestart === false) {
        return;
      }

      // 退出码 7 为外部桥检测到微信重启或切换账号的主动重连信号，不计入崩溃熔断
      if (code === EXIT_WECHAT_RESTART) {
        status.wechatRestartRecoveries += 1;
        pushLog('sys', '检测到微信客户端重启/切号信号 (exit=7)，2.5s 后自动重连微信 4.x 桥…');
        clearRestartTimer();
        restartTimer = setTimeout(() => {
          restartTimer = null;
          if (desiredRunning) void start({ manual: false, consolePort });
        }, 2500);
        restartTimer.unref?.();
        return;
      }

      const now = Date.now();
      crashTimestamps = crashTimestamps.filter((t) => now - t < CRASH_WINDOW_MS);
      crashTimestamps.push(now);
      if (crashTimestamps.length > MAX_CRASHES_IN_WINDOW) {
        desiredRunning = false;
        status.lastError = '外部微信 4.x 桥在 2 分钟内连续退出超过 5 次，已暂停自动重启（请确认桌面微信 4.x 已登录且版本受支持）';
        pushLog('err', status.lastError);
        log(`[whale-launcher] ${status.lastError}`);
        return;
      }

      const delayMs = Math.min(20_000, 2000 * crashTimestamps.length);
      status.restartCount += 1;
      pushLog('sys', `将在 ${Math.round(delayMs / 1000)}s 后自动重启微信 4.x 桥（第 ${status.restartCount} 次）…`);
      clearRestartTimer();
      restartTimer = setTimeout(() => {
        restartTimer = null;
        if (desiredRunning) void start({ manual: false, consolePort });
      }, delayMs);
      restartTimer.unref?.();
    });

    return { ok: true, selectedInstall: chosen, status: getStatus() };
  }

  async function stop() {
    desiredRunning = false;
    clearRestartTimer();
    if (!child) {
      status.running = false;
      status.pid = null;
      return { ok: true, alreadyStopped: true, status: getStatus() };
    }
    if (stoppingPromise) return stoppingPromise;

    const proc = child;
    const pid = proc.pid;
    pushLog('sys', `正在平滑关闭托管微信 4.x 桥 (PID=${pid ?? '?'})…`);

    stoppingPromise = new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        stoppingPromise = null;
        status.running = false;
        status.pid = null;
        resolve({ ok: true, status: getStatus() });
      };

      proc.once('exit', finish);

      try {
        if (proc.stdin && !proc.stdin.destroyed) {
          proc.stdin.write('{"type":"shutdown"}\n');
          proc.stdin.end();
        }
      } catch {}

      const killFallback = setTimeout(() => {
        if (settled) return;
        try {
          if (process.platform === 'win32' && pid) {
            const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
              windowsHide: true,
              stdio: 'ignore',
            });
            killer.on('error', () => {
              try { proc.kill(); } catch {}
            });
          } else {
            proc.kill('SIGTERM');
          }
        } catch {}
      }, 1800);
      killFallback.unref?.();

      const hardDeadline = setTimeout(() => {
        if (!settled) {
          try { proc.kill('SIGKILL'); } catch {}
          finish();
        }
      }, 4500);
      hardDeadline.unref?.();
    });

    return stoppingPromise;
  }

  async function restart({ consolePort = 3120 } = {}) {
    await stop();
    crashTimestamps = [];
    return start({ manual: true, consolePort });
  }

  function clearLogs() {
    logRing.length = 0;
    return { ok: true };
  }

  function getLogs(maxLines = 160) {
    const lim = Math.max(1, Math.min(MAX_LOG_LINES, Number(maxLines) || 160));
    return logRing.slice(-lim);
  }

  function detect({ customPath = '', customDir = '' } = {}) {
    const candidates = detectInstallations({ customDir: String(customPath || customDir || '').trim() });
    return {
      ok: candidates.length > 0,
      preferred: candidates[0] || null,
      candidates,
    };
  }

  function getStatus({ includeLogs = true, probeInstalls = false } = {}) {
    ensureManagedDirs();
    const mCfg = readManagedLauncherCfg();
    const detectedList = probeInstalls ? detectInstallations() : (activeInstall ? [activeInstall] : []);
    const currentInst = activeInstall || detectedList[0] || null;
    return {
      config: mCfg,
      running: Boolean(child && status.running),
      pid: status.pid,
      startedAt: status.startedAt,
      lastExitAt: status.lastExitAt,
      lastExitCode: status.lastExitCode,
      lastSignal: status.lastSignal,
      lastError: status.lastError,
      restartCount: status.restartCount,
      wechatRestartRecoveries: status.wechatRestartRecoveries,
      activeInstall: currentInst,
      activeFlavor: currentInst?.flavor || '',
      activeDriverVersion: currentInst?.wechatautoVersion || '',
      activeInstallRoot: currentInst?.installRoot || '',
      activePythonExe: currentInst?.pythonExe || '',
      managedStateDir: managedRoot,
      ...(probeInstalls ? {
        detectedInstalls: detectedList,
        detected: { ok: detectedList.length > 0, preferred: detectedList[0] || null, candidates: detectedList },
      } : {}),
      managedDirs: {
        stickerOutboxDir,
        fileOutboxDir,
      },
      logCount: logRing.length,
      ...(includeLogs ? { logs: getLogs(160) } : {}),
    };
  }

  return {
    managedRoot,
    stickerOutboxDir,
    fileOutboxDir,
    detect,
    detectInstallations,
    inspectExternalBridgeDir,
    start,
    stop,
    restart,
    clearLogs,
    getLogs,
    getStatus,
  };
}
