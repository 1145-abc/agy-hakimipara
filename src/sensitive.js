// 共享的敏感信息审计正则：桥接回复、MCP 发送、审批/提问文本等统一使用，避免两处维护不一致。
// 拦截本机路径/凭据特征；凭据关键词需带赋值关系才判定，避免误伤正常聊天。
// UNC 的主机/共享名之间只有一个反斜杠；JSON 键名可能带引号。
// 这是内容审计的启发式规则，不能代替会话权限控制或对已知令牌的精确拦截。
//
// 两道内容闸门是**有意互补**的，不是重复实现：
//   ① 这里（启发式）：抓"长得像路径 / 像凭据赋值"的文本，任何一条出站文本都能过；
//   ② KNOWN_AGENT_TOKENS 精确名单（bridge.js）：抓**已知的**会话令牌原文，
//      覆盖 onebotSend / redactKnownTokensOnly 这类刻意不跑 SENSITIVE_RE 的发送路径。
// 为什么第二条不可省：32 位十六进制的裸会话令牌**不匹配**下面的正则（它既不是路径，
// 也没有 token= 这种赋值形态），只有精确名单能拦住它。
// 反过来，**不要**为了让这条正则"顺带"覆盖裸 32-hex 而往里加 [0-9a-f]{32}：
// 表情 md5、图片 URL、消息里的十六进制串本身就是 32-hex，加进去会把正常的表情包与消息
// 整条拦掉/打码（误伤面远大于收益）。要收紧令牌泄漏，请走精确名单那条路。
//
// ── 伪装归一化与防日常误伤 ──────────────────────────────────────────────────
//
// 攻击者可通过全角符号（`C：＼Users＼…`）、零宽字符（`C:\u200b\Users\…`）、单字插空格/连字符
// （`t o k e n = a b c` / `to-ken=abc`）或整段 Base64 编码绕过逐字匹配；但无差别把所有普通英文单词间
// 的空格全部删光再跑路径和中文「是/为」规则，会把 `选项 A: / B`、`颜文字 T:/ 哈哈`、`cookie 是我最爱吃的`、
// `The secret: always eat fish!` 全部误拦。
//
// 因此这里将检测拆为两层：
//   1. `BASE_SENSITIVE_RE`：在保留正常词间空格的规范化形式（NFKC + 剥零宽）及严格往返 Base64 解码形式上运行，
//      覆盖本机路径、高置信令牌前缀（ghp_/AIza/sk-/Bearer）与显式凭据赋值（中文「是/为」仅拦截右侧为 ASCII 凭据串）；
//   2. `COMPACT_CREDENTIAL_RE`：仅折叠单字符隔空插白与标识符分隔符 `._-`，专门抓混淆形态的显式 `[:=：]` 凭据赋值。

/** NFKC 归一 + 剥掉零宽与双向控制字符。 */
export function normalizeSensitiveText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, '');
}

function compactObfuscatedText(text) {
  // 1) 折叠单字符隔空插白（如 `t o k e n` -> `token`、`a b c 1 2 3` -> `abc123`、`密 码` -> `密码`），保留多字母英文单词间空格
  let out = String(text ?? '').replace(
    /(?<![A-Za-z0-9])[A-Za-z0-9\u4e00-\u9fff](?:[ \t._-]+[A-Za-z0-9\u4e00-\u9fff]){2,}(?![A-Za-z0-9])/g,
    (run) => run.replace(/[ \t._-]+/g, ''),
  );
  // 2) 折叠标识符内部的连字符/点/下划线（如 `to-ken` -> `token`、`api_key` -> `apikey`）与赋值符两侧空白
  out = out
    .replace(/(?<=[A-Za-z0-9])[._-]+(?=[A-Za-z0-9])/g, '')
    .replace(/[ \t]*([:=：])[ \t]*/g, '$1');
  return out;
}

function collectCanonicalAndCompactForms(value) {
  const canonical = normalizeSensitiveText(value);
  const canonicalForms = new Set([canonical]);
  const compactForms = new Set([compactObfuscatedText(canonical)]);

  const seeds = [canonical, canonical.replace(/[\s]+/g, '')];
  for (const seed of seeds) {
    for (const match of seed.matchAll(/[A-Za-z0-9+/_-]{16,}={0,2}/g)) {
      const raw = match[0].replace(/-/g, '+').replace(/_/g, '/');
      const padded = raw.replace(/=+$/, '');
      if (padded.length % 4 === 1) continue;
      const buffer = Buffer.from(padded, 'base64');
      if (buffer.length === 0) continue;
      if (buffer.toString('base64').replace(/=+$/, '') !== padded) continue; // 非严格 base64
      const decoded = buffer.toString('utf8');
      if (!Buffer.from(decoded, 'utf8').equals(buffer)) continue;           // 非合法 UTF-8
      const text = normalizeSensitiveText(decoded);
      canonicalForms.add(text);
      compactForms.add(compactObfuscatedText(text));
    }
  }
  return { canonicalForms: [...canonicalForms], compactForms: [...compactForms] };
}

/** 生成一份文本的等价形式集合，供逐条判定或外部诊断。 */
export function sensitiveTextForms(value) {
  const { canonicalForms, compactForms } = collectCanonicalAndCompactForms(value);
  return [...new Set([...canonicalForms, ...compactForms])];
}

const WIN_BACKSLASH_PATH_SRC = String.raw`(?<![A-Za-z0-9])[A-Za-z]:\\[A-Za-z0-9_.\u4e00-\u9fff~$-][^\s"'<>|]*`;
const WIN_SLASH_KNOWN_ROOTS_SRC = String.raw`(?:Users|Windows|Program\s*Files(?:\s*\(x86\))?|ProgramData|AppData|Temp|tmp|inetpub|Documents|Downloads|Desktop|cat-workspace)(?=$|[\\/\s"'<>|，。；！？、)])`;
const WIN_SLASH_PATH_SRC = String.raw`(?<![A-Za-z0-9])[A-Za-z]:\/(?:${WIN_SLASH_KNOWN_ROOTS_SRC}|[A-Za-z0-9_.\u4e00-\u9fff~$-]+(?:\/[A-Za-z0-9_.\u4e00-\u9fff~$-][^\s"'<>|]*|\.[A-Za-z0-9]{1,10}\b))[^\s"'<>|]*`;
const UNC_OR_UNIX_PATH_SRC = String.raw`\\\\[^\\\s"'<>|]+\\[^\s"'<>|]+|(?<![A-Za-z0-9])(?:\/home\/|\/Users\/|\/etc\/|\/var\/|\/root\/)[^\s"'<>|]*`;
const KNOWN_KEY_PREFIX_SRC = String.raw`\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bAIza[0-9A-Za-z_-]{30,}\b|\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b|\bbearer\s+[A-Za-z0-9_\-./+=]{12,}`;

const ALL_CRED_KEYS_SRC = String.raw`(?:(?<![A-Za-z0-9])(?:token|password|passwd|secret|api[_-]?key|authorization|bearer|access[_-]?key|credential|sessdata|bili[_-]?jct|cookie)(?![A-Za-z0-9])|密码|密钥|口令)`;
const STRICT_COLON_KEYS_SRC = String.raw`(?:(?<![A-Za-z0-9])(?:password|passwd|api[_-]?key|authorization|bearer|access[_-]?key|credential|sessdata|bili[_-]?jct)(?![A-Za-z0-9])|密码|密钥|口令)`;
const POLYSEMOUS_COLON_KEYS_SRC = String.raw`(?<![A-Za-z0-9])(?:token|secret|cookie)(?![A-Za-z0-9])`;
const NON_PLACEHOLDER_LOOKAHEAD = String.raw`(?!(?:null|none|true|false|undefined)\b)`;

const CRED_ASSIGN_SRC = [
  // 1. 显式等号赋值（token=abc、SESSDATA=...、bili_jct=...、密码=1234）
  String.raw`${ALL_CRED_KEYS_SRC}["']?\s*=\s*["']?${NON_PLACEHOLDER_LOOKAHEAD}[A-Za-z0-9_@#$%^&*+=.~/-]{3,}`,
  // 2. 明确凭据键的冒号赋值（api_key: xxx、password: xxx、密码: 123456、Authorization: Basic ...）
  String.raw`${STRICT_COLON_KEYS_SRC}["']?\s*[:：]\s*(?:bearer\s+)?["']?${NON_PLACEHOLDER_LOOKAHEAD}[A-Za-z0-9_@#$%^&*+=.~/-]{4,}`,
  // 3. 日常多义英文词（token/secret/cookie）冒号赋值：要求值含数字/符号或长度 >= 12，避免误拦 "The secret: always eat fish!"
  String.raw`${POLYSEMOUS_COLON_KEYS_SRC}["']?\s*[:：]\s*["']?${NON_PLACEHOLDER_LOOKAHEAD}(?:[A-Za-z0-9_@#$%^&*+=.~/-]{12,}|(?=[A-Za-z0-9_@#$%^&*+=.~/-]*[0-9_@#$%^&*+=.~/-])[A-Za-z0-9_@#$%^&*+=.~/-]{4,})`,
  // 4. 中文系动词「是/为」：仅当右侧为 ASCII 类凭据串（>=4 位）时拦截，放行「密码是什么呀」「口令是哈基米」「cookie 是我最爱吃的」
  String.raw`${ALL_CRED_KEYS_SRC}["']?\s*(?:是|为)\s*["']?${NON_PLACEHOLDER_LOOKAHEAD}[A-Za-z0-9_@#$%^&*+=.~/-]{4,}`,
].join('|');

const BASE_SENSITIVE_RE = new RegExp(
  `(${WIN_BACKSLASH_PATH_SRC}|${WIN_SLASH_PATH_SRC}|${UNC_OR_UNIX_PATH_SRC}|${KNOWN_KEY_PREFIX_SRC}|${CRED_ASSIGN_SRC})`,
  'i',
);

// 紧凑混淆形式专用：抓单字符隔空插白或连字符混淆的显式 [:=：] 凭据赋值（如 `t o k e n = a b c 1 2 3`、`to-ken=sk_123`）
const COMPACT_CREDENTIAL_RE = new RegExp(
  [
    String.raw`(?:(?<![A-Za-z0-9])(?:token|password|passwd|secret|apikey|authorization|bearer|accesskey|credential|sessdata|bilijct|cookie)(?![A-Za-z0-9])|密码|密钥|口令)["']?=["']?${NON_PLACEHOLDER_LOOKAHEAD}[A-Za-z0-9_@#$%^&*+=~/.-]{3,}`,
    String.raw`(?:(?<![A-Za-z0-9])(?:password|passwd|apikey|authorization|bearer|accesskey|credential|sessdata|bilijct)(?![A-Za-z0-9])|密码|密钥|口令)["']?[:：]["']?${NON_PLACEHOLDER_LOOKAHEAD}[A-Za-z0-9_@#$%^&*+=~/.-]{4,}`,
    String.raw`(?<![A-Za-z0-9])(?:token|secret|cookie)(?![A-Za-z0-9])["']?[:：]["']?${NON_PLACEHOLDER_LOOKAHEAD}(?:[A-Za-z0-9_@#$%^&*+=~/.-]{12,}|(?=[A-Za-z0-9_@#$%^&*+=~/.-]*[0-9_@#$%^&*+=~/.-])[A-Za-z0-9_@#$%^&*+=~/.-]{4,})`,
  ].join('|'),
  'i',
);

/**
 * 结构化敏感判定：`.test()` 会先归一化再分层匹配（伪装形态也能命中，且不误伤日常口语）。
 *
 * 保持 `RegExp` 的形状（`source` / `flags` / `.test()`）是为了不改动既有调用方 ——
 * 桥接里有多处直接用 `SENSITIVE_RE.test(...)`，还有一处用 `SENSITIVE_RE.source` 动态补 `g` 做替换。
 */
export const SENSITIVE_RE = new class StructuredSensitiveRegExp extends RegExp {
  test(value) {
    const { canonicalForms, compactForms } = collectCanonicalAndCompactForms(value);
    if (canonicalForms.some((form) => BASE_SENSITIVE_RE.test(form))) return true;
    return compactForms.some((form) => COMPACT_CREDENTIAL_RE.test(form));
  }
}(BASE_SENSITIVE_RE.source, BASE_SENSITIVE_RE.flags);

/** 供需要"原始正则"的调用方使用（例如做替换时）。 */
export const SENSITIVE_PATTERN = BASE_SENSITIVE_RE;
