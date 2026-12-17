/**
 * 插件商店远端链接、GitHub 仓库 / Gist / 未合并 PR (`pr:编号`) 一键拉取与归一化模块 (src/market-remote-import.js)
 *
 * 支持来源：
 * 1. `pr:78` / `pr#78` / `#78` / `https://github.com/<owner>/<repo>/pull/<num>` -> 拉取 PR 中 `extensions/<id>/*` 源码（未合并 PR 零门槛试装）
 * 2. `https://github.com/<owner>/<repo>` 或 `/tree/<branch>[/<subpath>]` -> 下载仓库归档或子目录
 * 3. `https://github.com/<owner>/<repo>/blob/<branch>/<path>.mjs` -> 转为 raw 直链单文件插件
 * 4. `https://gist.github.com/[<user>/]<gistId>` -> 拉取 Gist 文件集
 * 5. 任意 HTTPS `.zip` / `.mjs` / `.js` 直链（严格阻断 HTTP 明文与内网回环 SSRF，单包上限 20 MiB）
 */
import net from 'node:net';
import { proxyAwareFetch } from './system-proxy.js';
import { readZipBuffer } from './extension-market.js';

export const MAX_REMOTE_IMPORT_BYTES = 20 * 1024 * 1024;
const DEFAULT_REPO = 'LeisureLake/agy-hakimipara';
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const PR_SHORT_RE = /^(?:pr\s*[:#]?\s*|#)(\d{1,7})$/i;

function isPrivateOrLoopbackHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
  ) {
    return true;
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    const parts = host.split('.').map((n) => Number(n));
    const [a, b] = parts;
    if (
      a === 0
      || a === 10
      || a === 127
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  } else if (ipVer === 6) {
    if (
      host === '::1'
      || host === '::'
      || host.startsWith('fc')
      || host.startsWith('fd')
      || host.startsWith('fe80:')
      || host.startsWith('::ffff:127.')
      || host.startsWith('::ffff:10.')
      || host.startsWith('::ffff:192.168.')
    ) {
      return true;
    }
  }
  return false;
}

export function isRemoteExtensionSpec(raw) {
  const txt = String(raw || '').trim();
  if (!txt) return false;
  if (PR_SHORT_RE.test(txt)) return true;
  if (/^https?:\/\//i.test(txt)) return true;
  return false;
}

export function parseRemoteExtensionSpec(raw, { defaultRepo = DEFAULT_REPO } = {}) {
  const txt = String(raw || '').trim();
  if (!txt) throw new Error('远端插件地址不能为空');

  const prShort = PR_SHORT_RE.exec(txt);
  if (prShort) {
    const repo = REPO_SLUG_RE.test(defaultRepo) ? defaultRepo : DEFAULT_REPO;
    return {
      kind: 'github-pr',
      repo,
      prNumber: Number(prShort[1]),
      preferredId: '',
    };
  }

  let parsed;
  try {
    parsed = new URL(txt);
  } catch {
    throw new Error(`无效的远端插件链接或 PR 标识：${txt.slice(0, 120)}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('远端插件导入仅支持安全的 HTTPS 链接（或 pr:编号 简写）');
  }
  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error('远端插件导入禁止访问本机回环或私有内网地址');
  }

  const host = parsed.hostname.toLowerCase();
  const segs = parsed.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));

  if (host === 'github.com' && segs.length >= 2) {
    const owner = segs[0];
    const repoName = segs[1].replace(/\.git$/i, '');
    const repo = `${owner}/${repoName}`;
    if (!REPO_SLUG_RE.test(repo)) {
      throw new Error(`无效的 GitHub 仓库路径：${repo}`);
    }
    if (segs[2] === 'pull' && /^\d+$/.test(segs[3] || '')) {
      return {
        kind: 'github-pr',
        repo,
        prNumber: Number(segs[3]),
        preferredId: parsed.searchParams.get('ext') || '',
      };
    }
    if (segs[2] === 'blob' && segs.length >= 5) {
      const branch = segs[3];
      const fileRel = segs.slice(4).join('/');
      const rawUrl = `https://raw.githubusercontent.com/${owner}/${repoName}/${encodeURIComponent(branch)}/${fileRel.split('/').map(encodeURIComponent).join('/')}`;
      return {
        kind: 'direct-url',
        url: rawUrl,
        fileName: segs[segs.length - 1] || 'index.mjs',
      };
    }
    if (segs[2] === 'releases' || segs[2] === 'archive' || /\.zip$/i.test(parsed.pathname)) {
      return {
        kind: 'direct-url',
        url: parsed.href,
        fileName: segs[segs.length - 1] || `${repoName}.zip`,
      };
    }
    if (segs.length === 2 || segs[2] === 'tree') {
      const branch = segs[2] === 'tree' ? (segs[3] || '') : '';
      const subpath = segs[2] === 'tree' && segs.length > 4 ? segs.slice(4).join('/') : '';
      return {
        kind: 'github-repo',
        owner,
        repoName,
        repo,
        branch,
        subpath,
      };
    }
  }

  if (host === 'gist.github.com' && segs.length >= 1) {
    const gistId = /^[0-9a-f]{8,64}$/i.test(segs[segs.length - 1]) ? segs[segs.length - 1] : '';
    if (!gistId) throw new Error('无法从 Gist 链接中解析有效的 Gist ID');
    return { kind: 'github-gist', gistId };
  }

  const lastSeg = segs[segs.length - 1] || 'remote-extension';
  return {
    kind: 'direct-url',
    url: parsed.href,
    fileName: lastSeg,
  };
}

async function readBufferWithCap(res, maxBytes = MAX_REMOTE_IMPORT_BYTES, label = '远端插件包') {
  const lenHeader = Number(res?.headers?.get?.('content-length'));
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) {
    try { await res?.body?.cancel?.(); } catch {}
    throw new Error(`${label} 体积超过安全上限 (${lenHeader} > ${maxBytes} 字节)`);
  }
  const reader = res?.body?.getReader?.();
  if (reader) {
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const part = Buffer.from(value);
        total += part.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw new Error(`${label} 体积超过安全上限 (>${maxBytes} 字节)`);
        }
        chunks.push(part);
      }
      return Buffer.concat(chunks);
    } finally {
      try { reader.releaseLock?.(); } catch {}
    }
  }
  const ab = await res.arrayBuffer();
  const buf = Buffer.from(ab);
  if (buf.length > maxBytes) {
    throw new Error(`${label} 体积超过安全上限 (${buf.length} > ${maxBytes} 字节)`);
  }
  return buf;
}

async function fetchJsonWithGhHeaders(fetcher, url, githubToken = '') {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error('远端请求地址未通过 HTTPS / SSRF 安全校验');
  }
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'agy-hakimipara-market-importer',
  };
  if (githubToken) headers.Authorization = `Bearer ${githubToken}`;
  const res = await fetcher(url, { headers, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    const msg = data?.message || `HTTP ${res.status}`;
    throw new Error(`GitHub 接口访问失败 (${res.status}): ${msg}`);
  }
  return data;
}

async function fetchBinarySafe(fetcher, url, { githubToken = '', maxBytes = MAX_REMOTE_IMPORT_BYTES, label = '远端文件' } = {}) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error('远端下载地址未通过 HTTPS / SSRF 安全校验');
  }
  const headers = { 'User-Agent': 'agy-hakimipara-market-importer' };
  if (githubToken && (parsed.hostname === 'api.github.com' || parsed.hostname.endsWith('.githubusercontent.com') || parsed.hostname === 'github.com')) {
    headers.Authorization = `Bearer ${githubToken}`;
  }
  const res = await fetcher(url, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(45_000),
  });
  if (res.url) {
    const finalParsed = new URL(res.url);
    if (finalParsed.protocol !== 'https:' || isPrivateOrLoopbackHost(finalParsed.hostname)) {
      try { await res?.body?.cancel?.(); } catch {}
      throw new Error('远端重定向目标未通过 HTTPS / SSRF 安全校验');
    }
  }
  if (!res.ok) {
    try { await res?.body?.cancel?.(); } catch {}
    throw new Error(`${label} 下载失败 (HTTP ${res.status})`);
  }
  const buffer = await readBufferWithCap(res, maxBytes, label);
  return {
    buffer,
    contentType: String(res.headers?.get?.('content-type') || ''),
  };
}

export async function resolveRemoteExtensionInput(rawSpec, {
  fetcher = proxyAwareFetch,
  defaultRepo = DEFAULT_REPO,
  githubToken = '',
  overrideId = '',
  overrideName = '',
} = {}) {
  const spec = parseRemoteExtensionSpec(rawSpec, { defaultRepo });

  if (spec.kind === 'github-pr') {
    const prInfo = await fetchJsonWithGhHeaders(
      fetcher,
      `https://api.github.com/repos/${spec.repo}/pulls/${spec.prNumber}`,
      githubToken,
    );
    const headRepo = String(prInfo?.head?.repo?.full_name || spec.repo).trim();
    const headSha = String(prInfo?.head?.sha || '').trim();

    const allFiles = [];
    for (let page = 1; page <= 5; page += 1) {
      const pageItems = await fetchJsonWithGhHeaders(
        fetcher,
        `https://api.github.com/repos/${spec.repo}/pulls/${spec.prNumber}/files?per_page=100&page=${page}`,
        githubToken,
      );
      if (!Array.isArray(pageItems) || pageItems.length === 0) break;
      allFiles.push(...pageItems);
      if (pageItems.length < 100) break;
    }

    // 优先检查 PR 是否包含了 packages/<id>-v<ver>.zip，否则按 extensions/<id>/<relPath> 收集纯源码 PR
    const byExtId = new Map();
    const zipCandidates = [];
    for (const f of allFiles) {
      if (!f || f.status === 'removed' || typeof f.filename !== 'string') continue;
      const fn = f.filename.replace(/\\/g, '/');
      const extMatch = /^extensions\/([a-z][a-z0-9-]{1,39})\/(.+)$/.exec(fn);
      if (extMatch) {
        const [, extId, relPath] = extMatch;
        if (!byExtId.has(extId)) byExtId.set(extId, []);
        byExtId.get(extId).push({ relPath, rawUrl: f.raw_url || '', fullPath: fn });
        continue;
      }
      if (/^packages\/[a-z][a-z0-9-]{1,39}-v[^/]+\.zip$/i.test(fn)) {
        zipCandidates.push({ fullPath: fn, rawUrl: f.raw_url || '' });
      }
    }

    const wantedId = String(overrideId || spec.preferredId || '').trim();
    if (byExtId.size > 0) {
      let chosenId = '';
      if (wantedId && byExtId.has(wantedId)) {
        chosenId = wantedId;
      } else if (byExtId.size === 1) {
        chosenId = [...byExtId.keys()][0];
      } else {
        throw new Error(`PR #${spec.prNumber} 同时包含多个插件 (${[...byExtId.keys()].join(', ')})，请在 overrideId 中指定要试装的插件 ID`);
      }
      const items = byExtId.get(chosenId);
      let totalBytes = 0;
      const files = [];
      for (const item of items) {
        const dlUrl = (REPO_SLUG_RE.test(headRepo) && /^[0-9a-f]{7,64}$/i.test(headSha))
          ? `https://raw.githubusercontent.com/${headRepo}/${headSha}/${item.fullPath.split('/').map(encodeURIComponent).join('/')}`
          : item.rawUrl;
        if (!dlUrl) throw new Error(`PR #${spec.prNumber} 文件缺少可下载地址：${item.relPath}`);
        const { buffer } = await fetchBinarySafe(fetcher, dlUrl, {
          githubToken,
          maxBytes: MAX_REMOTE_IMPORT_BYTES - totalBytes,
          label: `PR #${spec.prNumber} (${item.relPath})`,
        });
        totalBytes += buffer.length;
        files.push({
          path: item.relPath,
          contentBase64: buffer.toString('base64'),
        });
      }
      return {
        files,
        fileName: `${chosenId}-pr-${spec.prNumber}`,
        overrideId: wantedId || chosenId,
        ...(overrideName ? { overrideName } : {}),
        remoteSource: {
          kind: 'github-pr',
          repo: spec.repo,
          prNumber: spec.prNumber,
          headSha,
        },
      };
    }

    if (zipCandidates.length === 1) {
      const z = zipCandidates[0];
      const dlUrl = (REPO_SLUG_RE.test(headRepo) && /^[0-9a-f]{7,64}$/i.test(headSha))
        ? `https://raw.githubusercontent.com/${headRepo}/${headSha}/${z.fullPath.split('/').map(encodeURIComponent).join('/')}`
        : z.rawUrl;
      const { buffer } = await fetchBinarySafe(fetcher, dlUrl, {
        githubToken,
        label: `PR #${spec.prNumber} 安装包`,
      });
      return {
        zipBase64: buffer.toString('base64'),
        fileName: z.fullPath.split('/').pop() || `pr-${spec.prNumber}.zip`,
        ...(overrideId ? { overrideId } : {}),
        ...(overrideName ? { overrideName } : {}),
        remoteSource: { kind: 'github-pr', repo: spec.repo, prNumber: spec.prNumber, headSha },
      };
    }

    throw new Error(`PR #${spec.prNumber} 中未检测到有效的插件源码目录（extensions/<id>/...）`);
  }

  if (spec.kind === 'github-repo') {
    let branch = spec.branch;
    if (!branch) {
      const repoMeta = await fetchJsonWithGhHeaders(
        fetcher,
        `https://api.github.com/repos/${spec.repo}`,
        githubToken,
      );
      branch = String(repoMeta?.default_branch || 'main').trim() || 'main';
    }
    const zipUrl = `https://codeload.github.com/${spec.owner}/${spec.repoName}/zip/refs/heads/${encodeURIComponent(branch)}`;
    const { buffer } = await fetchBinarySafe(fetcher, zipUrl, {
      githubToken,
      label: `GitHub 仓库 ${spec.repo}@${branch}`,
    });
    if (!spec.subpath) {
      return {
        zipBase64: buffer.toString('base64'),
        fileName: `${spec.repoName}.zip`,
        ...(overrideId ? { overrideId } : {}),
        ...(overrideName ? { overrideName } : {}),
        remoteSource: { kind: 'github-repo', repo: spec.repo, branch },
      };
    }
    const entries = readZipBuffer(buffer);
    const cleanSub = spec.subpath.replace(/^\/+|\/+$/g, '');
    const files = [];
    for (const [entryPath, contentBuf] of entries.entries()) {
      const slash = entryPath.indexOf('/');
      const withoutTop = slash > 0 ? entryPath.slice(slash + 1) : entryPath;
      if (withoutTop === cleanSub || withoutTop.startsWith(`${cleanSub}/`)) {
        const rel = withoutTop.slice(cleanSub.length).replace(/^\/+/, '');
        if (rel) {
          files.push({ path: rel, contentBase64: contentBuf.toString('base64') });
        }
      }
    }
    if (files.length === 0) {
      throw new Error(`在仓库 ${spec.repo}@${branch} 中未找到子目录 ${cleanSub}`);
    }
    const leafName = cleanSub.split('/').pop() || spec.repoName;
    return {
      files,
      fileName: leafName,
      ...(overrideId ? { overrideId } : {}),
      ...(overrideName ? { overrideName } : {}),
      remoteSource: { kind: 'github-repo', repo: spec.repo, branch, subpath: cleanSub },
    };
  }

  if (spec.kind === 'github-gist') {
    const gist = await fetchJsonWithGhHeaders(
      fetcher,
      `https://api.github.com/gists/${spec.gistId}`,
      githubToken,
    );
    const gistFiles = gist?.files && typeof gist.files === 'object' ? Object.values(gist.files) : [];
    if (gistFiles.length === 0) throw new Error('该 GitHub Gist 中没有文件');
    const files = [];
    let totalBytes = 0;
    for (const gf of gistFiles) {
      if (!gf?.filename) continue;
      let buf;
      if (gf.truncated && gf.raw_url) {
        const dl = await fetchBinarySafe(fetcher, gf.raw_url, {
          githubToken,
          maxBytes: MAX_REMOTE_IMPORT_BYTES - totalBytes,
          label: `Gist 文件 ${gf.filename}`,
        });
        buf = dl.buffer;
      } else {
        buf = Buffer.from(String(gf.content || ''), 'utf8');
      }
      totalBytes += buf.length;
      if (totalBytes > MAX_REMOTE_IMPORT_BYTES) {
        throw new Error('Gist 文件总大小超过 20MB 安全上限');
      }
      files.push({ path: String(gf.filename), contentBase64: buf.toString('base64') });
    }
    return {
      files,
      fileName: `gist-${spec.gistId.slice(0, 10)}`,
      ...(overrideId ? { overrideId } : {}),
      ...(overrideName ? { overrideName } : {}),
      remoteSource: { kind: 'github-gist', gistId: spec.gistId },
    };
  }

  const { buffer, contentType } = await fetchBinarySafe(fetcher, spec.url, {
    githubToken,
    label: `远端插件 ${spec.fileName}`,
  });
  const isZipMagic = buffer.length >= 4
    && buffer[0] === 0x50
    && buffer[1] === 0x4b
    && (buffer[2] === 0x03 || buffer[2] === 0x05);
  if (isZipMagic || /\.zip$/i.test(spec.fileName) || /application\/zip/i.test(contentType)) {
    return {
      zipBase64: buffer.toString('base64'),
      fileName: /\.zip$/i.test(spec.fileName) ? spec.fileName : `${spec.fileName}.zip`,
      ...(overrideId ? { overrideId } : {}),
      ...(overrideName ? { overrideName } : {}),
      remoteSource: { kind: 'direct-zip', url: spec.url },
    };
  }
  const mjsName = /\.(?:mjs|js)$/i.test(spec.fileName) ? spec.fileName : `${spec.fileName || 'index'}.mjs`;
  return {
    files: [{ path: mjsName, contentBase64: buffer.toString('base64') }],
    fileName: mjsName,
    ...(overrideId ? { overrideId } : {}),
    ...(overrideName ? { overrideName } : {}),
    remoteSource: { kind: 'direct-script', url: spec.url },
  };
}
