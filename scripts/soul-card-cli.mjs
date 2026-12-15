#!/usr/bin/env node
/**
 * Soul Card Studio 零常驻 Token 共创命令行工具 (scripts/soul-card-cli.mjs)
 *
 * 专供 Antigravity IDE 主会话 Agent 在触发 `soul-card-studio` 技能时按需调用（平时 0 MCP 工具常驻开销）：
 * - list        : 列出全部本地角色卡、当前启用状态、会话绑定与 SHA-256 摘要
 * - inspect     : 读取单张角色卡完整原文、YAML 元数据、SHA-256 与历史快照列表
 * - write       : 带 SHA-256 乐观锁与自动历史快照备份 (`before_cli_edit`) 写入/更新角色卡，
 *                 支持绑定头像 (`--avatar`)、同步生图工作室 ⭐本人参考图 (`--sync-self-ref`)、
 *                 立即设为全局人格 (`--apply`) 或绑定指定试聊会话 (`--session`)
 * - rollback    : 回滚到指定历史快照（默认保留当前绑定头像）
 * - share-check : 公开分享 / 投稿前隐私（QQ号/手机号/本机路径/密钥）与画师署名自检
 * - export-pack : 一键打包符合 SparkBubble/agy-soul-cards PR 目录规范的 `.zip` 投稿包
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CODE_ROOT, resolveDataDir } from '../src/runtime-paths.js';
import { createRoleAndPresetFileManager } from '../src/bridge/role-preset-files.js';
import { createRefImageStore } from '../src/ref-image-lib.js';
import { createSoulMarketManager } from '../src/soul-market.js';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import {
  ROLE_FRONTMATTER_FIELD_ORDER,
  extractRoleMetadata,
  listRoleSnapshots,
  mergeSnapshotKeepingCurrentAvatar,
  parseRoleFrontmatter,
  readRoleSnapshot,
  saveRoleSnapshot,
  serializeRoleFrontmatter,
} from '../src/role-card.js';
import {
  buildSoulCardsSubmissionZip,
  computeRoleContentSha256,
  inspectRoleCardForSharing,
} from '../src/role-cocreate-and-share.js';

const __filename = fileURLToPath(import.meta.url);

function sanitizeRoleName(raw) {
  return String(raw ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .replace(/\.+$/g, '')
    .trim()
    .slice(0, 40);
}

function canonicalSessionKey(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (s === 'desktop:pet') return 'desktop:pet';
  if (/^(?:qq:)?(?:private|group):/i.test(s)) return s.replace(/^qq:/i, '');
  if (/^wechat:(?:private|group):/i.test(s)) return s;
  return s;
}

function atomicWriteText(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, String(content ?? ''), 'utf8');
  fs.renameSync(tmp, filePath);
}

function atomicWriteJson(filePath, obj) {
  atomicWriteText(filePath, JSON.stringify(obj, null, 2) + '\n');
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

const BOOLEAN_CLI_FLAGS = new Set([
  'help', 'stdin', 'force', 'sync-self-ref', 'apply',
  'no-keep-avatar', 'auto-redact', 'confirm-warnings',
]);

function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      const k = arg.slice(2, eqIdx);
      flags[k] = arg.slice(eqIdx + 1);
      continue;
    }
    const k = arg.slice(2);
    if (BOOLEAN_CLI_FLAGS.has(k)) {
      flags[k] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined) {
      flags[k] = next;
      i += 1;
    } else {
      flags[k] = true;
    }
  }
  return { command: positionals[0] || 'help', positionals: positionals.slice(1), flags };
}

function buildToolkit(explicitDataDir = '') {
  const dataDir = resolveDataDir(explicitDataDir);
  const stateDir = path.join(dataDir, 'state');
  const rolesDir = path.join(dataDir, 'roles');
  const snapshotsDir = path.join(stateDir, 'role-snapshots');
  const roleStateFile = path.join(stateDir, 'role.json');
  const configFile = path.join(dataDir, 'config.json');
  fs.mkdirSync(rolesDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const cfg = readJsonSafe(configFile, {});
  const roleFiles = createRoleAndPresetFileManager({
    rootDir: dataDir,
    codeRoot: CODE_ROOT,
    stateDir,
    atomicWriteText,
    sanitizeRoleName,
  });
  const refImageStore = createRefImageStore({
    rootDir: dataDir,
    atomicWriteJson,
  });
  const soulMarket = createSoulMarketManager({
    stateDir,
    rolesDir,
    snapshotsDir,
    refImageStore,
    validateRoleName: roleFiles.validateRoleName,
    validateRoleContent: roleFiles.validateRoleContent,
    readRoleContent: roleFiles.readRoleContent,
    writeRoleContent: roleFiles.writeRoleContent,
    listRoles: roleFiles.listRoles,
    atomicWriteJson,
  });

  function readRoleState() {
    const fallbackRole = fs.existsSync(path.join(rolesDir, '双子星猫.md')) ? '双子星猫' : null;
    const raw = readJsonSafe(roleStateFile, { role: fallbackRole, mode: 'active', overrides: {} });
    const overrides = {};
    if (raw?.overrides && typeof raw.overrides === 'object' && !Array.isArray(raw.overrides)) {
      for (const [k, v] of Object.entries(raw.overrides)) {
        const ck = canonicalSessionKey(k);
        const rn = sanitizeRoleName(v);
        if (ck && rn) overrides[ck] = rn;
      }
    }
    return {
      role: raw?.role ? sanitizeRoleName(raw.role) || null : null,
      mode: raw?.mode === 'silent' ? 'silent' : 'active',
      overrides,
    };
  }

  function writeRoleState(next) {
    atomicWriteJson(roleStateFile, {
      role: next.role ?? null,
      mode: next.mode === 'silent' ? 'silent' : 'active',
      overrides: next.overrides || {},
    });
  }

  async function notifyLiveBridgeSelfRefSync(roleName) {
    const tokenFile = path.join(stateDir, 'console-token');
    if (!fs.existsSync(tokenFile)) return false;
    const token = fs.readFileSync(tokenFile, 'utf8').trim();
    if (!token) return false;
    const port = Number(cfg?.consolePort) || 3100;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/roles/sync-self-ref`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-console-token': token,
        },
        body: JSON.stringify({ name: roleName }),
        signal: AbortSignal.timeout(1500),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  return {
    dataDir,
    stateDir,
    rolesDir,
    snapshotsDir,
    cfg,
    roleFiles,
    refImageStore,
    soulMarket,
    readRoleState,
    writeRoleState,
    notifyLiveBridgeSelfRefSync,
  };
}

function patchFrontmatterFields(rawContent, patch = {}) {
  const hasAnyPatch = Object.values(patch).some((v) => v !== undefined && v !== '');
  const parsed = parseRoleFrontmatter(rawContent);
  if (!hasAnyPatch && !parsed.hasFrontmatter) return rawContent;
  const nextMeta = {
    ...(parsed.hasFrontmatter ? parsed.meta : { schemaVersion: 1, kind: 'character' }),
  };
  for (const key of ['name', 'id', 'tagline', 'anchor', 'avatar', 'avatarCredit', 'author', 'license', 'defaultMode', 'version']) {
    if (patch[key] !== undefined && String(patch[key]).trim() !== '') {
      nextMeta[key] = String(patch[key]).trim();
    }
  }
  if (patch.tags !== undefined && String(patch.tags).trim() !== '') {
    nextMeta.tags = String(patch.tags)
      .split(/[,，]+/)
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 12);
  }
  nextMeta.updatedAt = new Date().toISOString();
  return serializeRoleFrontmatter(nextMeta, parsed.body.trim(), ROLE_FRONTMATTER_FIELD_ORDER);
}

async function runCli(argv = process.argv.slice(2)) {
  const { command, flags } = parseCliArgs(argv);
  if (command === 'help' || flags.help) {
    const usage = {
      ok: true,
      tool: 'soul-card-cli',
      commands: [
        'list [--data-dir <dir>]',
        'inspect --name <角色名> [--data-dir <dir>]',
        'write --name <角色名> (--file <mdPath> | --content <markdown> | --stdin) [--expected-sha256 <hex>] [--force] [--avatar <imgPath>] [--avatar-credit <署名>] [--anchor <灵魂锚点>] [--tagline <简介>] [--tags <a,b>] [--author <作者>] [--license <协议>] [--sync-self-ref] [--apply] [--session <sessionKey>]',
        'rollback --name <角色名> --snapshot <snapshotId> [--no-keep-avatar]',
        'share-check --name <角色名> [--auto-redact]',
        'export-pack --name <角色名> [--out <zipPath>] [--lang zh-CN|en|ja] [--author <作者>] [--github <id>] [--license <协议>] [--avatar-credit <署名>] [--auto-redact]',
        'diary --name <角色名> [--peer owner] [--impression <我眼中的Ta>] [--nickname <专属称呼>] [--add <第一人称手账>] [--mood <心情>] [--delete <id>]',
      ],
    };
    process.stdout.write(JSON.stringify(usage, null, 2) + '\n');
    return 0;
  }

  const tk = buildToolkit(typeof flags['data-dir'] === 'string' ? flags['data-dir'] : '');

  if (command === 'list') {
    const rs = tk.readRoleState();
    const summaries = tk.roleFiles.roleSummaries().map((item) => {
      const content = tk.roleFiles.readRoleContent(item.name);
      return {
        ...item,
        sha256: computeRoleContentSha256(content),
      };
    });
    process.stdout.write(JSON.stringify({
      ok: true,
      dataDir: tk.dataDir,
      current: rs.role,
      mode: rs.mode,
      overrides: rs.overrides,
      roles: summaries,
    }, null, 2) + '\n');
    return 0;
  }

  if (command === 'inspect') {
    const roleName = tk.roleFiles.validateRoleName(flags.name || flags.role);
    const fp = tk.roleFiles.roleFilePath(roleName);
    if (!fs.existsSync(fp)) {
      process.stdout.write(JSON.stringify({ ok: false, code: 'ERR_NOT_FOUND', error: `角色卡「${roleName}」不存在` }) + '\n');
      return 1;
    }
    const content = tk.roleFiles.readRoleContent(roleName);
    const meta = extractRoleMetadata(content, roleName);
    const av = tk.soulMarket.readRoleAvatar(roleName);
    const rs = tk.readRoleState();
    process.stdout.write(JSON.stringify({
      ok: true,
      name: roleName,
      filePath: fp,
      sha256: computeRoleContentSha256(content),
      isCurrentGlobal: rs.role === roleName,
      boundSessions: Object.entries(rs.overrides).filter(([, r]) => r === roleName).map(([k]) => k),
      hasAvatar: Boolean(av),
      avatarFile: av?.fileName || meta.avatar || '',
      meta: { ...meta, body: undefined },
      warnings: tk.roleFiles.roleWarnings(content),
      snapshots: listRoleSnapshots(tk.snapshotsDir, roleName),
      content,
    }, null, 2) + '\n');
    return 0;
  }

  if (command === 'write') {
    const roleName = tk.roleFiles.validateRoleName(flags.name || flags.role);
    const fp = tk.roleFiles.roleFilePath(roleName);
    const existsOnDisk = fs.existsSync(fp);
    const prevContent = existsOnDisk ? tk.roleFiles.readRoleContent(roleName) : '';
    const currentSha256 = existsOnDisk ? computeRoleContentSha256(prevContent) : '';
    const expectedSha256 = typeof flags['expected-sha256'] === 'string'
      ? flags['expected-sha256'].trim().toLowerCase()
      : '';

    if (existsOnDisk && expectedSha256 && expectedSha256 !== currentSha256 && flags.force !== true) {
      process.stdout.write(JSON.stringify({
        ok: false,
        conflict: true,
        code: 'ERR_ROLE_SHA256_MISMATCH',
        name: roleName,
        expectedSha256,
        currentSha256,
        error: `角色卡「${roleName}」磁盘内容已变化（可能刚在控制台修改过），请先重新执行 inspect 获取最新内容与 sha256，或加 --force 备份后强制覆盖`,
      }, null, 2) + '\n');
      return 2;
    }

    let nextRaw = '';
    if (typeof flags.file === 'string' && flags.file.trim()) {
      nextRaw = fs.readFileSync(path.resolve(flags.file), 'utf8');
    } else if (typeof flags.content === 'string') {
      nextRaw = flags.content;
    } else if (flags.stdin === true) {
      nextRaw = fs.readFileSync(0, 'utf8');
    } else if (existsOnDisk) {
      nextRaw = prevContent;
    } else {
      throw new Error('新建角色卡必须通过 --file <路径>、--content <文本> 或 --stdin 提供 Markdown 内容');
    }

    let storedAvatar = null;
    if (typeof flags.avatar === 'string' && flags.avatar.trim()) {
      const avAbs = path.resolve(flags.avatar);
      const avBuf = fs.readFileSync(avAbs);
      storedAvatar = tk.soulMarket.storeAvatarBytes(avBuf, path.basename(avAbs));
    }

    nextRaw = patchFrontmatterFields(nextRaw, {
      name: typeof flags['display-name'] === 'string' ? flags['display-name'] : undefined,
      tagline: typeof flags.tagline === 'string' ? flags.tagline : undefined,
      anchor: typeof flags.anchor === 'string' ? flags.anchor : undefined,
      tags: typeof flags.tags === 'string' ? flags.tags : undefined,
      author: typeof flags.author === 'string' ? flags.author : undefined,
      license: typeof flags.license === 'string' ? flags.license : undefined,
      avatar: storedAvatar?.fileName,
      avatarCredit: typeof flags['avatar-credit'] === 'string' ? flags['avatar-credit'] : undefined,
    });

    const validated = tk.roleFiles.validateRoleContent(nextRaw);
    let snapshot = null;
    if (existsOnDisk && prevContent !== validated) {
      snapshot = saveRoleSnapshot(tk.snapshotsDir, roleName, prevContent, {
        reason: 'before_cli_edit',
      });
    }
    tk.roleFiles.writeRoleContent(roleName, validated);

    let selfRefSync = null;
    if (flags['sync-self-ref'] === true) {
      const liveSynced = await tk.notifyLiveBridgeSelfRefSync(roleName);
      const localSync = tk.soulMarket.syncRoleAvatarToSelfRef({ roleName });
      selfRefSync = {
        synced: true,
        liveBridgeNotified: liveSynced,
        reused: localSync.reused,
        entryId: localSync.entry?.id || '',
      };
    }

    const rs = tk.readRoleState();
    let appliedGlobal = false;
    let appliedSession = '';
    if (flags.apply === true) {
      rs.role = roleName;
      appliedGlobal = true;
    }
    if (typeof flags.session === 'string' && flags.session.trim()) {
      const sk = canonicalSessionKey(flags.session);
      if (sk) {
        rs.overrides[sk] = roleName;
        appliedSession = sk;
      }
    }
    if (appliedGlobal || appliedSession) {
      tk.writeRoleState(rs);
    }

    const sha256 = computeRoleContentSha256(validated);
    process.stdout.write(JSON.stringify({
      ok: true,
      role: roleName,
      created: !existsOnDisk,
      filePath: fp,
      sha256,
      chars: validated.length,
      avatarFile: storedAvatar?.fileName || extractRoleMetadata(validated, roleName).avatar || '',
      snapshotSaved: snapshot,
      selfRefSync,
      appliedGlobal,
      appliedSession,
      warnings: tk.roleFiles.roleWarnings(validated),
    }, null, 2) + '\n');
    return 0;
  }

  if (command === 'rollback') {
    const roleName = tk.roleFiles.validateRoleName(flags.name || flags.role);
    const snapshotId = String(flags.snapshot || flags.id || '').trim();
    if (!snapshotId) throw new Error('请通过 --snapshot <snapshotId> 指定要恢复的历史版本');
    const snap = readRoleSnapshot(tk.snapshotsDir, roleName, snapshotId);
    if (!snap) {
      process.stdout.write(JSON.stringify({ ok: false, code: 'ERR_SNAPSHOT_NOT_FOUND', error: `未找到快照 ${snapshotId}` }) + '\n');
      return 1;
    }
    const fp = tk.roleFiles.roleFilePath(roleName);
    const curr = fs.existsSync(fp) ? tk.roleFiles.readRoleContent(roleName) : '';
    if (curr && curr !== snap.content) {
      saveRoleSnapshot(tk.snapshotsDir, roleName, curr, { reason: 'before_rollback' });
    }
    const keepAvatar = flags['no-keep-avatar'] !== true;
    const restored = (curr && keepAvatar)
      ? mergeSnapshotKeepingCurrentAvatar(snap.content, curr)
      : snap.content;
    tk.roleFiles.writeRoleContent(roleName, restored);
    process.stdout.write(JSON.stringify({
      ok: true,
      role: roleName,
      restoredSnapshotId: snapshotId,
      keptCurrentAvatar: keepAvatar,
      sha256: computeRoleContentSha256(restored),
      chars: restored.length,
    }, null, 2) + '\n');
    return 0;
  }

  if (command === 'share-check') {
    const roleName = tk.roleFiles.validateRoleName(flags.name || flags.role);
    const fp = tk.roleFiles.roleFilePath(roleName);
    if (!fs.existsSync(fp)) throw new Error(`角色卡「${roleName}」不存在`);
    const rawContent = tk.roleFiles.readRoleContent(roleName);
    const av = tk.soulMarket.readRoleAvatar(roleName);
    const audit = inspectRoleCardForSharing({
      roleName,
      rawContent,
      hasAvatar: Boolean(av),
      avatarFileName: av?.fileName || '',
      ownerQq: tk.cfg?.ownerQQ || '',
      autoRedact: flags['auto-redact'] === true,
    });
    process.stdout.write(JSON.stringify(audit, null, 2) + '\n');
    return audit.clean ? 0 : 2;
  }

  if (command === 'export-pack') {
    const roleName = tk.roleFiles.validateRoleName(flags.name || flags.role);
    const fp = tk.roleFiles.roleFilePath(roleName);
    if (!fs.existsSync(fp)) throw new Error(`角色卡「${roleName}」不存在`);
    const rawContent = tk.roleFiles.readRoleContent(roleName);
    const av = tk.soulMarket.readRoleAvatar(roleName);
    const patchMeta = {};
    if (typeof flags.author === 'string') patchMeta.author = flags.author;
    if (typeof flags.license === 'string') patchMeta.license = flags.license;
    if (typeof flags['avatar-credit'] === 'string') patchMeta.avatarCredit = flags['avatar-credit'];

    const pack = buildSoulCardsSubmissionZip({
      roleName,
      rawContent,
      lang: typeof flags.lang === 'string' ? flags.lang : 'zh-CN',
      category: typeof flags.category === 'string' ? flags.category : 'companion',
      avatarBuffer: av?.buffer || null,
      avatarFileName: av?.fileName || '',
      githubHandle: typeof flags.github === 'string' ? flags.github : '',
      ownerQq: tk.cfg?.ownerQQ || '',
      patchMeta,
      autoRedact: flags['auto-redact'] === true,
      confirmWarnings: flags['confirm-warnings'] === true,
    });

    const outPath = typeof flags.out === 'string' && flags.out.trim()
      ? path.resolve(flags.out)
      : path.resolve(process.cwd(), pack.fileName);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, pack.zipBuffer);

    process.stdout.write(JSON.stringify({
      ok: true,
      role: roleName,
      slug: pack.slug,
      outPath,
      sizeBytes: pack.sizeBytes,
      sha256: pack.sha256,
      zipMd5Preview: createHash('sha256').update(pack.zipBuffer).digest('hex').slice(0, 12),
      files: pack.files,
      readyForPr: pack.audit.readyForPr,
      warnings: pack.audit.warnings,
    }, null, 2) + '\n');
    return 0;
  }

  if (command === 'diary') {
    const roleName = tk.roleFiles.validateRoleName(flags.name || flags.role);
    const peerKey = typeof flags.peer === 'string' && flags.peer.trim() ? flags.peer.trim() : 'owner';
    const mem = createSqliteMemoryEngine({
      stateDir: tk.stateDir,
      getOwnerQq: () => tk.cfg?.ownerQQ || '',
    });
    try {
      if (flags.delete !== undefined && flags.delete !== true) {
        const del = mem.deleteRoleDiaryEntry(Number(flags.delete), { roleName });
        process.stdout.write(JSON.stringify({
          ok: true,
          role: roleName,
          peerKey,
          deleted: del.deleted,
          diaries: mem.listRoleDiaries({ roleName, peerKey, limit: 20 }),
        }, null, 2) + '\n');
        return 0;
      }
      if (typeof flags.impression === 'string' || typeof flags.nickname === 'string') {
        mem.upsertRoleBond({
          roleName,
          peerKey,
          ...(typeof flags.impression === 'string' ? { impression: flags.impression } : {}),
          ...(typeof flags.nickname === 'string' ? { sharedNickname: flags.nickname } : {}),
        });
      }
      if (typeof flags.add === 'string' && flags.add.trim()) {
        mem.addRoleDiaryEntry({
          roleName,
          peerKey,
          mood: typeof flags.mood === 'string' ? flags.mood : '',
          entry: flags.add,
          source: 'cli',
        });
      }
      process.stdout.write(JSON.stringify({
        ok: true,
        role: roleName,
        peerKey,
        bond: mem.getRoleBond({ roleName, peerKey }),
        diaries: mem.listRoleDiaries({ roleName, peerKey, limit: 20 }),
      }, null, 2) + '\n');
      return 0;
    } finally {
      mem.close();
    }
  }

  throw new Error(`未知命令: ${command}（运行 node scripts/soul-card-cli.mjs --help 查看用法）`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  runCli().then(
    (code) => { process.exitCode = code; },
    (err) => {
      process.stdout.write(JSON.stringify({
        ok: false,
        code: err?.code || 'ERR_CLI_FAILED',
        error: err?.message || String(err),
        ...(err?.audit ? { audit: err.audit } : {}),
      }, null, 2) + '\n');
      process.exitCode = 1;
    },
  );
}

export { runCli };
