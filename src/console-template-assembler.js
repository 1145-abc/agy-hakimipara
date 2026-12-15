/**
 * 控制台 HTML 分片模板递归组装器 (src/console-template-assembler.js)
 *
 * 支持 `<!-- @include partials/xxx.html -->` 指令递归展开，
 * 内置目录越界防护、URL/file:// 参数自动转换与全分片 `mtimeMs:size` 零读盘指纹缓存。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ASSEMBLED_CACHE = new Map();
const INCLUDE_DIRECTIVE_RE = /<!--\s*@include\s+([A-Za-z0-9_./-]+\.html)\s*-->/g;

export function clearConsoleTemplateCache() {
  ASSEMBLED_CACHE.clear();
}

function assembleInternal(entryFilePath, { rootDir = '', maxDepth = 6 } = {}) {
  const normalizedEntry = (
    entryFilePath instanceof URL
    || (typeof entryFilePath === 'string' && entryFilePath.startsWith('file://'))
  )
    ? fileURLToPath(entryFilePath)
    : String(entryFilePath || '');
  const entryAbs = path.resolve(normalizedEntry);
  const baseRoot = path.resolve(rootDir || path.dirname(entryAbs));
  const baseRootWithSep = baseRoot.endsWith(path.sep) ? baseRoot : baseRoot + path.sep;

  const cached = ASSEMBLED_CACHE.get(entryAbs);
  if (cached && cached.baseRoot === baseRoot) {
    let allFresh = true;
    for (const [depPath, expectedSig] of cached.deps) {
      try {
        const st = fs.statSync(depPath);
        if (`${st.mtimeMs}:${st.size}` !== expectedSig) {
          allFresh = false;
          break;
        }
      } catch {
        allFresh = false;
        break;
      }
    }
    if (allFresh) {
      return { html: cached.html, files: [...cached.deps.keys()] };
    }
  }

  const deps = new Map();

  function expandFile(absFile, depth, stack) {
    if (depth > maxDepth) {
      throw new Error(`模板分片嵌套超过最大深度 (${maxDepth}): ${absFile}`);
    }
    if (absFile !== baseRoot && !absFile.startsWith(baseRootWithSep)) {
      throw new Error(`模板分片路径越界被拦截 (escaped root directory): ${absFile}`);
    }
    if (stack.has(absFile)) {
      throw new Error(`检测到循环模板分片引用: ${absFile}`);
    }
    const st = fs.statSync(absFile);
    deps.set(absFile, `${st.mtimeMs}:${st.size}`);
    const raw = fs.readFileSync(absFile, 'utf8');
    if (!raw.includes('@include')) return raw;

    const nextStack = new Set(stack);
    nextStack.add(absFile);
    return raw.replace(INCLUDE_DIRECTIVE_RE, (_full, relTarget) => {
      const targetAbs = path.resolve(baseRoot, String(relTarget || '').trim());
      return expandFile(targetAbs, depth + 1, nextStack);
    });
  }

  const html = expandFile(entryAbs, 0, new Set());
  ASSEMBLED_CACHE.set(entryAbs, { html, deps, baseRoot });
  return { html, files: [...deps.keys()] };
}

export function assembleConsoleTemplate(entryFilePath, options = undefined) {
  const result = assembleInternal(entryFilePath, options || {});
  if (options && typeof options === 'object') {
    return result;
  }
  return result.html;
}

export function readConsoleHtmlCached(codeRoot) {
  const publicDir = path.join(codeRoot, 'public');
  const entry = path.join(publicDir, 'console.html');
  return assembleInternal(entry, { rootDir: publicDir }).html;
}
