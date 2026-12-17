// MCP 内嵌单文件控制台无损词法瘦身器 (src/mcp-console-compactor.js)
// 在零第三方依赖下，安全剥离 CSS 与 JS 的注释、空行与行首缩进（100% 保护引号字符串与跨行模板字面量）。

export function compactCssPreservingStrings(cssText) {
  const src = String(cssText || '');
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const c = src[i];
        out += c;
        i += 1;
        if (c === '\\' && i < n) {
          out += src[i];
          i += 1;
        } else if (c === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

export function compactJsPreservingTemplates(jsText) {
  const src = String(jsText || '');
  const n = src.length;
  const out = [];
  let i = 0;
  let atLineStart = true;
  // 栈元素: { mode: 'template' } | { mode: 'expr', braceDepth: number }
  const tplStack = [];

  const inTemplateRaw = () => tplStack.length > 0 && tplStack[tplStack.length - 1].mode === 'template';

  while (i < n) {
    if (inTemplateRaw()) {
      const ch = src[i];
      if (ch === '\\' && i + 1 < n) {
        out.push(ch, src[i + 1]);
        i += 2;
        continue;
      }
      if (ch === '`') {
        out.push(ch);
        tplStack.pop();
        i += 1;
        atLineStart = false;
        continue;
      }
      if (ch === '$' && src[i + 1] === '{') {
        out.push('$', '{');
        tplStack.push({ mode: 'expr', braceDepth: 0 });
        i += 2;
        atLineStart = false;
        continue;
      }
      out.push(ch);
      i += 1;
      continue;
    }

    if (atLineStart) {
      while (i < n && (src[i] === ' ' || src[i] === '\t' || src[i] === '\r')) i += 1;
      if (i >= n) break;
      if (src[i] === '\n') {
        i += 1;
        continue;
      }
      if (src[i] === '/' && src[i + 1] === '/') {
        i += 2;
        while (i < n && src[i] !== '\n') i += 1;
        if (i < n && src[i] === '\n') i += 1;
        atLineStart = true;
        continue;
      }
      if (src[i] === '/' && src[i + 1] === '*') {
        i += 2;
        while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
        i += 2;
        continue;
      }
      atLineStart = false;
    }

    const ch = src[i];
    if (ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '\n') {
      out.push('\n');
      i += 1;
      atLineStart = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      out.push(ch);
      i += 1;
      while (i < n) {
        const c = src[i];
        out.push(c);
        i += 1;
        if (c === '\\' && i < n) {
          out.push(src[i]);
          i += 1;
        } else if (c === q || c === '\n') {
          if (c === '\n') atLineStart = true;
          break;
        }
      }
      continue;
    }
    if (ch === '`') {
      out.push(ch);
      tplStack.push({ mode: 'template' });
      i += 1;
      continue;
    }
    if (tplStack.length > 0 && tplStack[tplStack.length - 1].mode === 'expr') {
      const top = tplStack[tplStack.length - 1];
      if (ch === '{') {
        top.braceDepth += 1;
      } else if (ch === '}') {
        if (top.braceDepth === 0) {
          out.push(ch);
          tplStack.pop();
          i += 1;
          continue;
        }
        top.braceDepth -= 1;
      }
    }
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

export function compactHtmlPreservingBlocks(htmlText) {
  const src = String(htmlText || '');
  const protectedBlocks = [];
  const tokenPrefix = '__HAKIMI_HTML_BLK_';
  const masked = src.replace(/<(script|style|pre|textarea)\b[^>]*>[\s\S]*?<\/\1>/gi, (m) => {
    const idx = protectedBlocks.length;
    protectedBlocks.push(m);
    return `${tokenPrefix}${idx}__`;
  });
  const compacted = masked
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .map((line) => line.replace(/^[ \t]+/, '').replace(/[ \t]+$/g, ''))
    .filter(Boolean)
    .join('\n');
  return compacted.replace(/__HAKIMI_HTML_BLK_(\d+)__/g, (_m, idxStr) => protectedBlocks[Number(idxStr)] || '');
}
