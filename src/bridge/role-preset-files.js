/**
 * 人格卡片与沙箱预设提示词文件管理器 (src/bridge/role-preset-files.js)
 *
 * 从 src/bridge.js 渐进剥离的高内聚文件读写层：
 * - roles/<name>.md 列举、摘要统计、模式标记告警、Windows 保留名校验与原子写入
 * - cat-workspace/AGENTS.md 沙箱协议读取、历史备份轮转与安全边界体检
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  extractRoleMetadata,
  GEN1_ROLE_LINE_RE,
  parseRoleFrontmatter,
  parseRoleSections,
  roleCharStats,
} from '../role-card.js';

export const ROLE_NAME_MAX = 40;
export const ROLE_CONTENT_MAX_BYTES = 64 * 1024;
export const ROLE_INJECT_MAX_CHARS_DEFAULT = 8000;
export const PRESET_NAMES = Object.freeze({ v1: 'qq-chat', v2: 'qq-chat-v2' });
const PRESET_BACKUP_KEEP = 10;

const ROLE_RESERVED_NAMES = new Set(['README']);
const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

export function applyRoleInjectLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return ROLE_INJECT_MAX_CHARS_DEFAULT;
  return Math.min(20000, Math.max(1000, Math.round(n)));
}

export function firstMeaningfulLine(content) {
  const { meta, body, hasFrontmatter } = parseRoleFrontmatter(String(content ?? ''));
  if (hasFrontmatter && typeof meta?.tagline === 'string' && meta.tagline.trim()) {
    return meta.tagline.trim().slice(0, 80);
  }
  for (const line of String(body ?? '').split('\n')) {
    const t = line.replace(/^#+\s*/, '').replace(/^[-*>]+\s*/, '').trim();
    if (t && t !== '---') return t.slice(0, 80);
  }
  return '';
}

export function createRoleAndPresetFileManager({
  rootDir,
  codeRoot,
  stateDir,
  atomicWriteText,
  sanitizeRoleName,
  getRoleInjectMaxChars = () => ROLE_INJECT_MAX_CHARS_DEFAULT,
}) {
  const ROLES_DIR = path.join(rootDir, 'roles');
  const PRESET_BACKUP_DIR = path.join(stateDir, 'preset-backups');
  const ROLE_PRESET_STAT_TTL_MS = 1500;
  const roleFileHotCache = new Map(); // filePath -> { content, mtimeMs, size, checkedAt }
  let presetFileHotCache = null; // { filePath, content, mtimeMs, size, checkedAt }

  function invalidateRolePresetCache(roleName = '') {
    if (roleName) {
      roleFileHotCache.delete(path.join(ROLES_DIR, `${roleName}.md`));
    } else {
      roleFileHotCache.clear();
    }
    presetFileHotCache = null;
  }

  function listRoles() {
    try {
      return fs.readdirSync(ROLES_DIR)
        .filter((f) => f.endsWith('.md') && f !== 'README.md')
        .map((f) => f.slice(0, -3))
        .sort((a, b) => a.localeCompare(b, 'zh-CN'));
    } catch {
      return [];
    }
  }

  function roleFilePath(name) {
    return path.join(ROLES_DIR, `${name}.md`);
  }

  function roleWarnings(content, mode = 'v2') {
    const text = String(content ?? '');
    const warnings = [];
    const stats = roleCharStats(text);
    const maxChars = getRoleInjectMaxChars();
    const injected = mode === 'v1' ? stats.v1 : stats.v2;
    if (injected > maxChars) {
      warnings.push(`超出注入上限：当前模式实际注入 ${injected} 字符，只有前 ${maxChars} 字符会进入提示词（可在配置里调 role.maxInjectChars）`);
    }
    const untagged = parseRoleSections(text)
      .filter((section) => section.mode === 'all')
      .map((section) => section.lines.join('\n'))
      .join('\n');
    if (GEN1_ROLE_LINE_RE.test(untagged)) {
      warnings.push('未标记的小节里含一代仿真专用指令（[SILENT] / 空格分句 / 自动转发…），二代下这些行会被兜底过滤——建议把它们移到带 〔一代〕 标记的小节里');
    }
    if (/回复示例/.test(untagged) && /[\u4e00-\u9fff]\s+[\u4e00-\u9fff]/.test(untagged)) {
      warnings.push('“回复示例”节里的中文空格会被自动改写成逗号（二代不用空格分条），建议直接写逗号，或把该节标记为 〔一代〕');
    }
    return warnings;
  }

  function roleSummaries() {
    const maxChars = getRoleInjectMaxChars();
    return listRoles().map((name) => {
      const file = roleFilePath(name);
      try {
        const stat = fs.statSync(file);
        const content = fs.readFileSync(file, 'utf8');
        const stats = roleCharStats(content);
        const meta = extractRoleMetadata(content, name);
        const hasAvatar = Boolean(meta.avatar && fs.existsSync(path.join(stateDir, 'role-avatars', meta.avatar)));
        return {
          name,
          displayName: meta.name || name,
          tagline: meta.tagline || '',
          avatar: hasAvatar ? meta.avatar : '',
          hasAvatar,
          avatarCredit: meta.avatarCredit || '',
          author: meta.author || '',
          license: meta.license || '',
          anchor: meta.anchor || '',
          tags: meta.tags,
          source: meta.source || '',
          version: meta.version || '',
          hasFrontmatter: meta.hasFrontmatter,
          bytes: stat.size,
          chars: stats.bodyTotal ?? content.length,
          rawChars: content.length,
          lines: content.split('\n').length,
          mtime: stat.mtimeMs,
          excerpt: firstMeaningfulLine(content),
          injectedV1: Math.min(stats.v1, maxChars),
          injectedV2: Math.min(stats.v2, maxChars),
          charsV1: stats.v1,
          charsV2: stats.v2,
          hasModeTags: stats.v1Only > 0 || stats.v2Only > 0,
          truncated: stats.v1 > maxChars || stats.v2 > maxChars,
          warnings: roleWarnings(content).length,
        };
      } catch {
        return {
          name,
          bytes: 0,
          chars: 0,
          lines: 0,
          mtime: 0,
          excerpt: '',
          injectedV1: 0,
          injectedV2: 0,
          charsV1: 0,
          charsV2: 0,
          hasModeTags: false,
          truncated: false,
          warnings: 0,
        };
      }
    });
  }

  function validateRoleName(raw) {
    const name = sanitizeRoleName(raw);
    if (!name) throw new Error('人格名不能为空（仅限中文 / 字母 / 数字 / 横线）');
    if (name.length > ROLE_NAME_MAX) throw new Error(`人格名过长（最多 ${ROLE_NAME_MAX} 字）`);
    if (ROLE_RESERVED_NAMES.has(name)) throw new Error(`「${name}」是保留名称`);
    if (WINDOWS_RESERVED_NAMES.has(name.toUpperCase())) {
      throw new Error(`「${name}」是系统保留名称（Windows 设备名），请换一个`);
    }
    return name;
  }

  function validateRoleContent(raw) {
    const content = String(raw ?? '').replace(/\r\n/g, '\n').trim();
    if (!content) throw new Error('人格内容不能为空');
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > ROLE_CONTENT_MAX_BYTES) {
      throw new Error(`人格内容过长（${(bytes / 1024).toFixed(1)} KB，上限 ${ROLE_CONTENT_MAX_BYTES / 1024} KB）`);
    }
    return content;
  }

  function readRoleContent(name) {
    const fp = roleFilePath(name);
    const now = Date.now();
    const hit = roleFileHotCache.get(fp);
    if (hit && (now - hit.checkedAt) < ROLE_PRESET_STAT_TTL_MS) {
      return hit.content;
    }
    const st = fs.statSync(fp);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      hit.checkedAt = now;
      return hit.content;
    }
    const content = fs.readFileSync(fp, 'utf8');
    roleFileHotCache.set(fp, { content, mtimeMs: st.mtimeMs, size: st.size, checkedAt: now });
    if (roleFileHotCache.size > 64) {
      const oldest = roleFileHotCache.keys().next().value;
      if (oldest !== undefined) roleFileHotCache.delete(oldest);
    }
    return content;
  }

  function writeRoleContent(name, content) {
    fs.mkdirSync(ROLES_DIR, { recursive: true });
    const fp = roleFilePath(name);
    const normalized = content + (content.endsWith('\n') ? '' : '\n');
    roleFileHotCache.delete(fp);
    atomicWriteText(fp, normalized);
    try {
      const st = fs.statSync(fp);
      roleFileHotCache.set(fp, { content: normalized, mtimeMs: st.mtimeMs, size: st.size, checkedAt: Date.now() });
    } catch {}
  }

  function knownPresetName(raw) {
    const name = String(raw ?? '').trim();
    if (!name) return PRESET_NAMES.v2;
    return Object.values(PRESET_NAMES).includes(name) ? name : null;
  }

  function catAgentsMdPath() {
    return path.join(rootDir, 'cat-workspace', 'AGENTS.md');
  }

  function readPresetPromptText(_name) {
    const file = catAgentsMdPath();
    const now = Date.now();
    if (presetFileHotCache && presetFileHotCache.filePath === file && (now - presetFileHotCache.checkedAt) < ROLE_PRESET_STAT_TTL_MS) {
      return { text: presetFileHotCache.content, prefix: presetFileHotCache.content };
    }
    let st = null;
    try {
      st = fs.statSync(file);
    } catch {
      const fallback = path.join(codeRoot, 'cat-workspace', 'AGENTS.md');
      if (fs.existsSync(fallback)) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.copyFileSync(fallback, file);
        st = fs.statSync(file);
      } else {
        throw new Error('找不到隔离沙箱协议文件 cat-workspace/AGENTS.md');
      }
    }
    if (presetFileHotCache && presetFileHotCache.filePath === file && presetFileHotCache.mtimeMs === st.mtimeMs && presetFileHotCache.size === st.size) {
      presetFileHotCache.checkedAt = now;
      return { text: presetFileHotCache.content, prefix: presetFileHotCache.content };
    }
    const content = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    presetFileHotCache = { filePath: file, content, mtimeMs: st.mtimeMs, size: st.size, checkedAt: now };
    return { text: content, prefix: content };
  }

  function presetBackupPrefix(name) {
    return `${name}.AGENTS.md`;
  }

  function backupPresetFile(name) {
    presetFileHotCache = null;
    const file = catAgentsMdPath();
    if (!fs.existsSync(file)) return null;
    fs.mkdirSync(PRESET_BACKUP_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(PRESET_BACKUP_DIR, `${presetBackupPrefix(name)}.${stamp}`);
    fs.copyFileSync(file, dest);
    const prefix = `${presetBackupPrefix(name)}.`;
    const backups = fs.readdirSync(PRESET_BACKUP_DIR).filter((f) => f.startsWith(prefix)).sort();
    for (const stale of backups.slice(0, Math.max(0, backups.length - PRESET_BACKUP_KEEP))) {
      try { fs.rmSync(path.join(PRESET_BACKUP_DIR, stale)); } catch {}
    }
    return dest;
  }

  function listPresetBackups(name) {
    try {
      const prefix = `${presetBackupPrefix(name)}.`;
      return fs.readdirSync(PRESET_BACKUP_DIR)
        .filter((f) => f.startsWith(prefix))
        .sort()
        .reverse()
        .map((f) => ({ file: f, mtime: fs.statSync(path.join(PRESET_BACKUP_DIR, f)).mtimeMs }));
    } catch {
      return [];
    }
  }

  function presetStatus(name) {
    return {
      preset: name,
      label: 'Antigravity 猫猫沙箱协议 (cat-workspace/AGENTS.md)',
      sourceFile: 'cat-workspace/AGENTS.md',
      installed: fs.existsSync(catAgentsMdPath()),
      requiresRestart: false,
    };
  }

  function presetPromptWarnings(content) {
    const s = String(content ?? '');
    const warns = [];
    if (s.length < 200) warns.push('沙箱提示词较短，请确认未误删核心安全边界说明');
    if (!/onebot|qq_send_message|qq_mark_read/i.test(s)) {
      warns.push('提示词中未见常用 QQ MCP 工具说明（如 qq_send_message / qq_mark_read），二代仿真可能不知如何发言');
    }
    return warns;
  }

  return {
    ROLES_DIR,
    PRESET_BACKUP_DIR,
    listRoles,
    roleFilePath,
    roleWarnings,
    roleSummaries,
    validateRoleName,
    validateRoleContent,
    readRoleContent,
    writeRoleContent,
    knownPresetName,
    catAgentsMdPath,
    readPresetPromptText,
    backupPresetFile,
    listPresetBackups,
    presetStatus,
    presetPromptWarnings,
    invalidateRolePresetCache,
  };
}
