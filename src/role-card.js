// 人格卡（roles/<名称>.md）的解析、YAML Frontmatter 元数据、宏展开与「按仿真模式取用」。
//
// 兼容两类角色卡：
//   1. 传统纯 Markdown 人格卡（支持 〔一代〕 / 〔二代〕 显式小节标记）；
//   2. agy-soul / agy-soul-cards 规范的 YAML Frontmatter + 自由 Markdown 角色卡
//      （含 name / tagline / avatar / avatarCredit / anchor / tags / defaultMode 等头部元数据，
//       正文保留 --- 分隔线并支持 {{char}} / {{user}} 占位符安全展开）。
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

export const ROLE_INJECT_MODES = ['v1', 'v2'];

export const ROLE_FRONTMATTER_FIELD_ORDER = Object.freeze([
  'schemaVersion',
  'id',
  'kind',
  'name',
  'tagline',
  'avatar',
  'avatarCredit',
  'avatarCreditNote',
  'author',
  'license',
  'defaultMode',
  'anchor',
  'tags',
  'source',
  'version',
  'createdAt',
  'updatedAt',
]);

const YAML_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const SAFE_AVATAR_BASENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.(?:webp|png|jpe?g|svg)$/i;

// 模式标记：`〔二代〕` / `[v2]` / `（reserved2）` 等写法都认。
const MODE_TAGS = [
  { mode: 'v2', re: /[\[〔（(]\s*(?:二代|2\s*代|v2|reserved2)\s*[\]〕）)]/gi },
  { mode: 'v1', re: /[\[〔（(]\s*(?:一代|1\s*代|v1|reserved)\s*[\]〕）)]/gi },
];

function splitYamlInlineItems(inner) {
  const items = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (inDouble) {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      current += ch;
      if (ch === "'") {
        if (inner[i + 1] === "'") {
          current += inner[i + 1];
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
    } else if (ch === "'") {
      inSingle = true;
      current += ch;
    } else if (ch === ',') {
      items.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim().length > 0) items.push(current.trim());
  return items;
}

function parseYamlDoubleQuoted(raw) {
  let end = -1;
  let escaped = false;
  for (let i = 1; i < raw.length; i += 1) {
    const ch = raw[i];
    if (escaped) escaped = false;
    else if (ch === '\\') escaped = true;
    else if (ch === '"') {
      end = i;
      break;
    }
  }
  if (end === -1) return raw;
  const trailing = raw.slice(end + 1).trim();
  if (trailing && !trailing.startsWith('#')) return raw;
  const literal = raw.slice(0, end + 1);
  try {
    return JSON.parse(literal);
  } catch {
    return literal.slice(1, -1);
  }
}

function parseYamlSingleQuoted(raw) {
  let out = '';
  let end = -1;
  for (let i = 1; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "'") {
      if (raw[i + 1] === "'") {
        out += "'";
        i += 1;
      } else {
        end = i;
        break;
      }
    } else {
      out += ch;
    }
  }
  if (end === -1) return raw;
  const trailing = raw.slice(end + 1).trim();
  if (trailing && !trailing.startsWith('#')) return raw;
  return out;
}

function stripYamlTrailingComment(raw) {
  const idx = raw.search(/\s+#/);
  return idx === -1 ? raw.trim() : raw.slice(0, idx).trim();
}

function parseYamlScalarOrInline(rawValue) {
  const trimmed = String(rawValue ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('"')) return parseYamlDoubleQuoted(trimmed);
  if (trimmed.startsWith("'")) return parseYamlSingleQuoted(trimmed);

  if (trimmed.startsWith('[')) {
    let closeBracket = -1;
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (inDouble) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inDouble = false;
      } else if (inSingle) {
        if (ch === "'") {
          if (trimmed[i + 1] === "'") i += 1;
          else inSingle = false;
        }
      } else if (ch === '"') {
        inDouble = true;
      } else if (ch === "'") {
        inSingle = true;
      } else if (ch === ']') {
        closeBracket = i;
        break;
      }
    }
    if (closeBracket !== -1) {
      const trailing = trimmed.slice(closeBracket + 1).trim();
      if (!trailing || trailing.startsWith('#')) {
        const arrayText = trimmed.slice(0, closeBracket + 1);
        try {
          const parsed = JSON.parse(arrayText);
          if (Array.isArray(parsed)) return parsed;
        } catch {}
        const inner = trimmed.slice(1, closeBracket).trim();
        if (!inner) return [];
        return splitYamlInlineItems(inner).map((item) => parseYamlScalarOrInline(item));
      }
    }
  }

  const unquoted = stripYamlTrailingComment(trimmed);
  if (unquoted === 'true' || unquoted === 'True' || unquoted === 'TRUE') return true;
  if (unquoted === 'false' || unquoted === 'False' || unquoted === 'FALSE') return false;
  if (unquoted === 'null' || unquoted === 'Null' || unquoted === 'NULL' || unquoted === '~') return null;
  if (YAML_NUMBER_RE.test(unquoted)) {
    const num = Number(unquoted);
    if (Number.isFinite(num)) return num;
  }
  return unquoted;
}

function parseFrontmatterLines(lines) {
  const meta = {};
  let hasKey = false;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      i += 1;
      continue;
    }
    const match = /^([A-Za-z_][A-Za-z0-9_-]*)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (!match) {
      return { meta: {}, valid: false };
    }
    hasKey = true;
    const key = match[1];
    const rest = match[2];
    const restNoComment = rest.trim().startsWith('#') ? '' : rest.trim();

    if (restNoComment === '|' || restNoComment === '|-' || restNoComment === '>' || restNoComment === '>-') {
      const folded = restNoComment.startsWith('>');
      const blockLines = [];
      let baseIndent = -1;
      i += 1;
      while (i < lines.length) {
        const nextLine = lines[i];
        if (!nextLine.trim()) {
          blockLines.push('');
          i += 1;
          continue;
        }
        const indentMatch = /^([ \t]+)/.exec(nextLine);
        if (!indentMatch) break;
        if (baseIndent === -1) baseIndent = indentMatch[1].length;
        blockLines.push(nextLine.slice(Math.min(baseIndent, indentMatch[1].length)));
        i += 1;
      }
      while (blockLines.length > 0 && blockLines[blockLines.length - 1] === '') blockLines.pop();
      meta[key] = folded ? blockLines.join(' ').trim() : blockLines.join('\n');
      continue;
    }

    if (!restNoComment) {
      const arr = [];
      let j = i + 1;
      let foundList = false;
      while (j < lines.length) {
        const sub = lines[j];
        const subTrim = sub.trim();
        if (!subTrim || subTrim.startsWith('#')) {
          j += 1;
          continue;
        }
        const itemMatch = /^[ \t]*-(?:[ \t]+(.*))?$/.exec(sub);
        if (!itemMatch) break;
        foundList = true;
        arr.push(parseYamlScalarOrInline(itemMatch[1] ?? ''));
        j += 1;
      }
      meta[key] = foundList ? arr : null;
      i = foundList ? j : i + 1;
      continue;
    }

    meta[key] = parseYamlScalarOrInline(rest);
    i += 1;
  }
  return { meta, valid: hasKey || lines.every((l) => !l.trim() || l.trim().startsWith('#')) };
}

/**
 * 解析带可选 YAML Frontmatter 的角色卡 Markdown（兼容 agy-soul yaml-md 规范）：
 * - 仅识别位于第 1 行的 `---`（允许 UTF-8 BOM）且内部必须为合法键值行，绝不误判普通 Markdown 分隔线；
 * - 仅剥离首个闭合 `---`，完整保留正文中的所有 `---` 分隔线。
 * @param {string} raw
 * @returns {{ meta: Record<string, any>, body: string, hasFrontmatter: boolean, frontmatterLineCount: number }}
 */
export function parseRoleFrontmatter(raw) {
  if (typeof raw !== 'string') {
    return { meta: {}, body: '', hasFrontmatter: false, frontmatterLineCount: 0 };
  }
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const openMatch = /^---[ \t]*\r?\n/.exec(text);
  if (!openMatch) {
    return { meta: {}, body: text, hasFrontmatter: false, frontmatterLineCount: 0 };
  }

  let pos = openMatch[0].length;
  const fmLines = [];
  let closeEnd = -1;
  while (pos <= text.length) {
    const nlIndex = text.indexOf('\n', pos);
    let lineEnd;
    let nextPos;
    if (nlIndex === -1) {
      lineEnd = text.length;
      nextPos = text.length + 1;
    } else {
      lineEnd = nlIndex > pos && text[nlIndex - 1] === '\r' ? nlIndex - 1 : nlIndex;
      nextPos = nlIndex + 1;
    }
    const line = text.slice(pos, lineEnd);
    if (/^---[ \t]*$/.test(line)) {
      closeEnd = nlIndex === -1 ? text.length : nlIndex + 1;
      break;
    }
    fmLines.push(line);
    pos = nextPos;
  }

  if (closeEnd === -1) {
    return { meta: {}, body: text, hasFrontmatter: false, frontmatterLineCount: 0 };
  }

  const parsed = parseFrontmatterLines(fmLines);
  if (!parsed.valid) {
    return { meta: {}, body: text, hasFrontmatter: false, frontmatterLineCount: 0 };
  }

  let body = text.slice(closeEnd);
  let consumedBlankLines = 0;
  const sepMatch = /^\r?\n/.exec(body);
  if (sepMatch) {
    body = body.slice(sepMatch[0].length);
    consumedBlankLines = 1;
  }
  return {
    meta: parsed.meta,
    body,
    hasFrontmatter: true,
    // open delimiter (1) + fmLines.length + close delimiter (1) + optional blank separator
    frontmatterLineCount: 2 + fmLines.length + consumedBlankLines,
  };
}

function serializeYamlScalar(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  return JSON.stringify(String(value));
}

/**
 * 将元数据对象与自由 Markdown 正文序列化为 YAML Frontmatter + Markdown 文档。
 */
export function serializeRoleFrontmatter(meta = {}, body = '', fieldOrder = ROLE_FRONTMATTER_FIELD_ORDER) {
  const source = meta && typeof meta === 'object' ? meta : {};
  const orderedKeys = [];
  const seen = new Set();
  if (Array.isArray(fieldOrder)) {
    for (const key of fieldOrder) {
      if (Object.hasOwn(source, key) && source[key] !== undefined && !seen.has(key)) {
        orderedKeys.push(key);
        seen.add(key);
      }
    }
  }
  for (const key of Object.keys(source)) {
    if (source[key] !== undefined && !seen.has(key)) {
      orderedKeys.push(key);
      seen.add(key);
    }
  }

  const lines = [];
  for (const key of orderedKeys) {
    const val = source[key];
    if (Array.isArray(val)) {
      if (val.length === 0) {
        lines.push(`${key}: []`);
      } else {
        lines.push(`${key}:`);
        for (const item of val) lines.push(`  - ${serializeYamlScalar(item)}`);
      }
    } else {
      lines.push(`${key}: ${serializeYamlScalar(val)}`);
    }
  }

  const header = lines.length > 0 ? `---\n${lines.join('\n')}\n---\n` : '---\n---\n';
  const bodyStr = typeof body === 'string' ? body.replace(/^\r?\n/, '') : '';
  return bodyStr.length === 0 ? header : `${header}\n${bodyStr}`;
}

export function sanitizeAvatarFileName(raw) {
  const s = String(raw ?? '').trim();
  if (!s || s.includes('/') || s.includes('\\') || s.includes('..') || s.includes('\0')) return '';
  return SAFE_AVATAR_BASENAME_RE.test(s) ? s : '';
}

function cleanSingleLineMeta(raw, maxLen = 240) {
  const s = String(raw ?? '')
    .replace(/[\0\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s ? s.slice(0, maxLen) : '';
}

/**
 * 提取角色卡标准化元数据与去头后的纯正文。
 */
export function extractRoleMetadata(rawText, fallbackRoleName = '') {
  const parsed = parseRoleFrontmatter(String(rawText ?? ''));
  const m = parsed.meta || {};
  const fallback = cleanSingleLineMeta(fallbackRoleName, 80);
  const tags = Array.isArray(m.tags)
    ? [...new Set(m.tags.map((t) => cleanSingleLineMeta(t, 36)).filter(Boolean))].slice(0, 16)
    : [];
  return {
    hasFrontmatter: parsed.hasFrontmatter,
    rawMeta: m,
    id: cleanSingleLineMeta(m.id, 64) || fallback,
    kind: cleanSingleLineMeta(m.kind, 24) || 'character',
    name: cleanSingleLineMeta(m.name, 80) || fallback,
    tagline: cleanSingleLineMeta(m.tagline, 200),
    avatar: sanitizeAvatarFileName(m.avatar),
    avatarCredit: cleanSingleLineMeta(m.avatarCredit ?? m.credit, 160),
    avatarCreditNote: cleanSingleLineMeta(m.avatarCreditNote ?? m.creditNote, 280),
    author: cleanSingleLineMeta(m.author, 80),
    license: cleanSingleLineMeta(m.license, 120),
    defaultMode: cleanSingleLineMeta(m.defaultMode, 32),
    anchor: cleanSingleLineMeta(m.anchor, 320),
    tags,
    source: cleanSingleLineMeta(m.source, 160),
    version: cleanSingleLineMeta(m.version, 32),
    body: parsed.body,
  };
}

/**
 * 安全展开角色卡中的 `{{char}}` 与 `{{user}}` 宏（使用函数回调避免 `$&`/`$1` 替换污染）。
 * @param {string} text
 * @param {{ charName?: string, userName?: string }} [vars]
 */
export function expandRoleMacros(text, { charName = '', userName = '', char = '', user = '' } = {}) {
  if (typeof text !== 'string' || !text) return '';
  if (!text.includes('{{')) return text;
  const safeChar = cleanSingleLineMeta(charName || char, 64);
  const safeUser = cleanSingleLineMeta(userName || user, 64);
  let out = text;
  if (safeChar) {
    out = out.replace(/\{\{\s*char\s*\}\}/gi, () => safeChar);
  }
  if (safeUser) {
    out = out.replace(/\{\{\s*user\s*\}\}/gi, () => safeUser);
  }
  return out;
}

/**
 * 为尚未手写 YAML `anchor` 的旧版纯 Markdown 或导入角色卡自动提炼 <= 96 字的一句话灵魂锚点，
 * 供 promptDiet 续聊省流轮次常驻注入防声线退化。
 */
export function synthesizeFallbackRoleAnchor(rawText, fallbackRoleName = '') {
  const meta = extractRoleMetadata(rawText, fallbackRoleName);
  if (meta.anchor) return meta.anchor;
  const parts = [];
  if (meta.tagline) parts.push(meta.tagline);
  const bodyLines = String(meta.body || '').split('\n');
  for (const rawLine of bodyLines) {
    const t = rawLine.trim();
    if (!t || t === '---' || t.startsWith('#') || t.startsWith('```') || t.startsWith('>')) continue;
    if (/\[SILENT\]|空格分句|qq_send_message|qq_mark_read/i.test(t)) continue;
    const clean = t.replace(/^[-*+]\s+/, '').replace(/\*\*/g, '').trim();
    if (clean.length < 6) continue;
    if (!parts.includes(clean)) parts.push(clean);
    if (parts.join('；').length >= 78 || parts.length >= 2) break;
  }
  const joined = parts.join('；').replace(/\s+/g, ' ').trim();
  if (!joined) return '';
  return joined.length <= 96 ? joined : `${joined.slice(0, 95)}…`;
}

/**
 * 回滚历史快照文本时保留当前角色卡已绑定的头像与头像署名字段（对齐 agy-soul 历史恢复体验）。
 */
export function mergeSnapshotKeepingCurrentAvatar(snapshotContent, currentContent) {
  const snapParsed = parseRoleFrontmatter(String(snapshotContent ?? ''));
  const curMeta = extractRoleMetadata(String(currentContent ?? ''));
  if (!curMeta.avatar) return String(snapshotContent ?? '');
  if (snapParsed.hasFrontmatter) {
    const mergedMeta = {
      ...snapParsed.meta,
      avatar: curMeta.avatar,
      ...(curMeta.avatarCredit ? { avatarCredit: curMeta.avatarCredit } : {}),
      ...(curMeta.avatarCreditNote ? { avatarCreditNote: curMeta.avatarCreditNote } : {}),
    };
    return serializeRoleFrontmatter(mergedMeta, snapParsed.body);
  }
  // 若旧快照尚无 frontmatter，而当前卡已绑定了头像，则仅挂载最小头像头部并恢复旧正文
  const minimalMeta = {
    schemaVersion: 1,
    ...(curMeta.name ? { name: curMeta.name } : {}),
    avatar: curMeta.avatar,
    ...(curMeta.avatarCredit ? { avatarCredit: curMeta.avatarCredit } : {}),
    ...(curMeta.avatarCreditNote ? { avatarCreditNote: curMeta.avatarCreditNote } : {}),
  };
  return serializeRoleFrontmatter(minimalMeta, String(snapshotContent ?? ''));
}

function detectMode(heading) {
  for (const tag of MODE_TAGS) {
    tag.re.lastIndex = 0;
    if (tag.re.test(heading)) return tag.mode;
  }
  return 'all';
}

function stripModeTags(heading) {
  let out = String(heading);
  for (const tag of MODE_TAGS) {
    tag.re.lastIndex = 0;
    out = out.replace(tag.re, '');
  }
  return out.replace(/[ \t]+$/, '').replace(/[ \t]{2,}/g, ' ').trim();
}

/**
 * 按标题把人格卡拆成小节（自动剥离头部 YAML Frontmatter，防止元数据行混入提示词）。
 * @returns {{mode: 'all'|'v1'|'v2', heading: string|null, lines: string[]}[]}
 */
export function parseRoleSections(text) {
  const { body } = parseRoleFrontmatter(String(text ?? ''));
  const sections = [];
  let current = null;
  const normalized = String(body ?? '').replace(/\r\n?/g, '\n');
  for (const line of normalized.split('\n')) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (!heading) {
      if (!current) {
        current = { mode: 'all', heading: null, lines: [] };
        sections.push(current);
      }
      current.lines.push(line);
      continue;
    }
    const title = stripModeTags(heading[2]);
    current = { mode: detectMode(heading[2]), heading: title, lines: [`${heading[1]} ${title}`] };
    sections.push(current);
  }
  return sections;
}

/**
 * 取出某次仿真真正要注入的人格文本（已剥离 YAML Frontmatter 与模式标记，可选展开 {{char}}/{{user}} 宏）。
 * @param {'v1'|'v2'} mode
 * @param {{ charName?: string, userName?: string }} [macroVars]
 */
export function selectRoleText(text, mode, macroVars = null) {
  const want = mode === 'v1' ? 'v1' : 'v2';
  const joined = parseRoleSections(text)
    .filter((section) => section.mode === 'all' || section.mode === want)
    .map((section) => section.lines.join('\n'))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (macroVars && (macroVars.charName || macroVars.userName || macroVars.char || macroVars.user)) {
    return expandRoleMacros(joined, macroVars);
  }
  return joined;
}

/**
 * 报告每个小节在当前模式下是否会被注入，供控制台预览。
 * @param {'v1'|'v2'} mode
 */
export function roleSectionReport(text, mode) {
  const want = mode === 'v1' ? 'v1' : 'v2';
  return parseRoleSections(text).map((section) => ({
    heading: section.heading ?? '(开头部分)',
    mode: section.mode,
    injected: section.mode === 'all' || section.mode === want,
    chars: section.lines.join('\n').trim().length,
  }));
}

/** 统计各模式的字符数，用于控制台提示「去掉另一模式的专属小节与 YAML 头后还剩多少」。 */
export function roleCharStats(text) {
  const source = String(text ?? '').replace(/\r\n?/g, '\n');
  const { body, hasFrontmatter } = parseRoleFrontmatter(source);
  const cleanBody = String(body ?? '').replace(/\r\n?/g, '\n');
  const sections = parseRoleSections(source);
  const sum = (list) => list.reduce((total, section) => total + section.lines.join('\n').trim().length, 0);
  return {
    total: source.length,
    bodyTotal: cleanBody.length,
    hasFrontmatter,
    common: sum(sections.filter((section) => section.mode === 'all')),
    v1Only: sum(sections.filter((section) => section.mode === 'v1')),
    v2Only: sum(sections.filter((section) => section.mode === 'v2')),
    v1: selectRoleText(source, 'v1').length,
    v2: selectRoleText(source, 'v2').length,
  };
}

// 一代仿真遗留指令：未加模式标记时，这些行在二代下会被兜底过滤。
export const GEN1_ROLE_LINE_RE = /\[SILENT\]|空格分隔|按空格|用空格|空格分句|空格代表|自动转发|回复会自动|输出\s*\[SILENT\]/i;
const GEN1_ROLE_LINE_MATCH_RE = /\[SILENT\]|空格分隔|按空格|用空格|空格分句|空格代表|自动转发|回复会自动|输出\s*\[SILENT\]/gi;

/**
 * 逐行分析人格卡在二代仿真（v2）下哪些行会被跳过、兜底过滤或超上限截断。
 * YAML Frontmatter 头部行标记为 `frontmatter`（不计入注入预算，也不被当作旧版指令误删）。
 * @param {string} text
 * @param {{ maxChars?: number }} [opts]
 */
export function inspectRoleV2Filter(text, { maxChars = Infinity } = {}) {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
  const fm = parseRoleFrontmatter(normalized);
  const fmSkipLines = fm.hasFrontmatter ? fm.frontmatterLineCount : 0;
  const rawLines = normalized.split('\n');
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Number(maxChars) : Infinity;

  let currentMode = 'all';
  let currentHeading = '(开头部分)';
  let inExampleSection = false;
  let keptChars = 0;

  const lines = [];
  const filteredLines = [];
  let gen1DirectiveCount = 0;
  let v1SectionLineCount = 0;
  let overLimitLineCount = 0;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const lineNumber = i + 1;
    if (i < fmSkipLines) {
      lines.push({
        lineNumber,
        line,
        status: 'frontmatter',
        reason: null,
        matches: [],
        sectionHeading: '(YAML 元数据)',
      });
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      currentMode = detectMode(heading[2]);
      currentHeading = stripModeTags(heading[2]) || '(未命名小节)';
      if (currentMode === 'v1') {
        inExampleSection = false;
      } else if (/^##\s*.*回复示例/.test(`${heading[1]} ${currentHeading}`)) {
        inExampleSection = true;
      } else if (inExampleSection && /^#{1,2}\s/.test(line)) {
        inExampleSection = false;
      }
    }

    if (currentMode === 'v1') {
      const entry = {
        lineNumber,
        line,
        status: 'v1_section',
        reason: 'v1_section',
        matches: [],
        sectionHeading: currentHeading,
      };
      lines.push(entry);
      if (line.trim()) {
        v1SectionLineCount += 1;
        filteredLines.push(entry);
      }
      continue;
    }

    const effectiveLine = heading ? `${heading[1]} ${currentHeading}` : line;
    const nextChars = keptChars + effectiveLine.length + (keptChars > 0 ? 1 : 0);
    if (keptChars >= limit) {
      const entry = {
        lineNumber,
        line,
        status: 'over_limit',
        reason: 'over_limit',
        matches: [],
        sectionHeading: currentHeading,
      };
      lines.push(entry);
      if (line.trim()) {
        overLimitLineCount += 1;
        filteredLines.push(entry);
      }
      continue;
    }

    const matches = !inExampleSection ? [...line.matchAll(GEN1_ROLE_LINE_MATCH_RE)].map((m) => m[0]) : [];
    if (matches.length > 0) {
      const entry = {
        lineNumber,
        line,
        status: 'gen1_directive',
        reason: 'gen1_directive',
        matches,
        sectionHeading: currentHeading,
      };
      lines.push(entry);
      gen1DirectiveCount += 1;
      filteredLines.push(entry);
      keptChars = nextChars;
      continue;
    }

    keptChars = nextChars;
    lines.push({
      lineNumber,
      line,
      status: 'keep',
      reason: null,
      matches: [],
      sectionHeading: currentHeading,
    });
  }

  return {
    lines,
    filteredLines,
    gen1DirectiveCount,
    v1SectionLineCount,
    overLimitLineCount,
    totalFilteredCount: filteredLines.length,
  };
}

const SNAPSHOT_ID_RE = /^[a-zA-Z0-9_-]{6,80}$/;

function roleSnapshotDir(snapshotRoot, roleName) {
  const hash = createHash('sha256').update(String(roleName || ''), 'utf8').digest('hex').slice(0, 16);
  return path.join(String(snapshotRoot || ''), `role_${hash}`);
}

/**
 * 为人设内容保存一份历史快照（保存/删除/回滚前调用）。
 * 与最新一份快照内容完全一致时自动去重；超出 maxSnapshots 时清理最旧快照。
 */
export function saveRoleSnapshot(
  snapshotRoot,
  roleName,
  content,
  { reason = 'update', maxSnapshots = 20, nowMs = Date.now() } = {},
) {
  const name = String(roleName || '').trim();
  const body = String(content ?? '');
  if (!snapshotRoot || !name || !body.trim()) return { saved: false, reason: 'empty' };

  const dir = roleSnapshotDir(snapshotRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  const cap = Math.max(1, Math.min(100, Math.round(Number(maxSnapshots) || 20)));

  const existingFiles = fs.readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .reverse();

  if (existingFiles.length > 0) {
    try {
      const latest = JSON.parse(fs.readFileSync(path.join(dir, existingFiles[0]), 'utf8'));
      if (latest && latest.content === body) {
        return { saved: false, skipped: 'duplicate', id: latest.id };
      }
    } catch {}
  }

  const ts = Math.max(0, Math.round(Number(nowMs) || Date.now()));
  const rand = randomBytes(2).toString('hex');
  const id = `${ts}_${rand}`;
  const meta = extractRoleMetadata(body, name);
  const record = {
    id,
    role: name,
    savedAt: ts,
    reason: String(reason || 'update'),
    chars: body.length,
    bodyChars: meta.body.length,
    content: body,
  };
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(record, null, 2), 'utf8');

  const allAfter = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().reverse();
  for (let i = cap; i < allAfter.length; i += 1) {
    try { fs.rmSync(path.join(dir, allAfter[i]), { force: true }); } catch {}
  }
  return { saved: true, id, savedAt: ts, chars: body.length };
}

/**
 * 按时间倒序列出指定人设的历史快照摘要。
 */
export function listRoleSnapshots(snapshotRoot, roleName) {
  const name = String(roleName || '').trim();
  if (!snapshotRoot || !name) return [];
  const dir = roleSnapshotDir(snapshotRoot, name);
  if (!fs.existsSync(dir)) return [];

  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().reverse();
  const out = [];
  for (const file of files) {
    try {
      const obj = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      if (!obj || typeof obj.content !== 'string') continue;
      const meta = extractRoleMetadata(obj.content, name);
      const preview = String(meta.body || obj.content).replace(/\s+/g, ' ').trim().slice(0, 80);
      out.push({
        id: String(obj.id || file.replace(/\.json$/, '')),
        role: String(obj.role || name),
        savedAt: Number(obj.savedAt) || 0,
        reason: String(obj.reason || 'update'),
        chars: Number(obj.chars) || obj.content.length,
        preview,
      });
    } catch {}
  }
  return out;
}

/**
 * 读取指定人设的历史快照完整内容（严格校检 ID 防路径穿越）。
 */
export function readRoleSnapshot(snapshotRoot, roleName, snapshotId) {
  const name = String(roleName || '').trim();
  const sid = String(snapshotId || '').trim();
  if (!snapshotRoot || !name || !SNAPSHOT_ID_RE.test(sid)) return null;
  const dir = roleSnapshotDir(snapshotRoot, name);
  const fp = path.join(dir, `${sid}.json`);
  if (!fs.existsSync(fp)) return null;
  try {
    const obj = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (!obj || typeof obj.content !== 'string') return null;
    return obj;
  } catch {
    return null;
  }
}
