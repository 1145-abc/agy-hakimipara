#!/usr/bin/env node
/**
 * 零服务器 GitHub Discussions 点赞/评论热度同步与缺省主帖检查 CLI (scripts/sync-discussions-stats.mjs)
 *
 * 支持在 GitHub Actions 或本地离线 Fixture 下运行，同时适配：
 * - 角色卡集市 (`--mode cards`，如 `index.json` -> `stats.json`)
 * - 扩展市场 MOD 仓库 (`--mode mods`，如 `market-catalog/index.json` -> `market-catalog/stats.json`)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createMissingDiscussionsGraphql,
  fetchRepoDiscussionsGraphql,
  mergeStatsIntoCatalog,
  planMissingDiscussions,
} from '../src/discussions-stats-sync.js';

const __filename = fileURLToPath(import.meta.url);

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq !== -1) {
      flags[a.slice(2, eq)] = a.slice(eq + 1);
      continue;
    }
    const k = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[k] = next;
      i += 1;
    } else {
      flags[k] = true;
    }
  }
  return flags;
}

export async function runDiscussionsStatsSyncCli(argv = process.argv.slice(2)) {
  const flags = parseArgs(argv);
  if (flags.help) {
    process.stdout.write(JSON.stringify({
      ok: true,
      tool: 'sync-discussions-stats',
      usage: 'node scripts/sync-discussions-stats.mjs --catalog <index.json> [--stats-out <stats.json>] [--write-catalog] [--mode auto|cards|mods] [--repo Owner/Repo] [--category <slug>] [--fixtures <discussions.json>] [--create-missing]',
    }, null, 2) + '\n');
    return 0;
  }

  const catalogPath = path.resolve(String(flags.catalog || 'market-catalog/index.json'));
  if (!fs.existsSync(catalogPath)) {
    throw new Error(`找不到目录索引文件: ${catalogPath}`);
  }
  const catalogObj = JSON.parse(fs.readFileSync(catalogPath, 'utf8').replace(/^\uFEFF/, ''));
  const mode = String(flags.mode || 'auto').trim();
  const repoSlug = String(flags.repo || process.env.GITHUB_REPOSITORY || '').trim();

  let discussions = [];
  let repositoryId = '';
  let categoryId = '';

  if (typeof flags.fixtures === 'string' && flags.fixtures.trim()) {
    const rawFix = JSON.parse(fs.readFileSync(path.resolve(flags.fixtures), 'utf8').replace(/^\uFEFF/, ''));
    discussions = Array.isArray(rawFix) ? rawFix : (Array.isArray(rawFix?.discussions) ? rawFix.discussions : []);
  } else {
    const [owner, repo] = repoSlug.split('/');
    if (!owner || !repo) {
      throw new Error('在线同步请通过 --repo <Owner/Repo> 或环境变量 GITHUB_REPOSITORY 指定目标仓库，或用 --fixtures 指定离线快照');
    }
    const fetched = await fetchRepoDiscussionsGraphql({
      owner,
      repo,
      categorySlug: String(flags.category || ''),
      token: String(flags.token || process.env.GITHUB_TOKEN || ''),
    });
    discussions = fetched.discussions;
    repositoryId = fetched.repositoryId;
    categoryId = fetched.categoryId || (fetched.categories[0]?.id || '');
  }

  const plan = planMissingDiscussions(catalogObj, discussions, { mode, repo: repoSlug });
  let createdCount = 0;
  if (flags['create-missing'] === true && plan.missing.length > 0 && !flags.fixtures) {
    const createdNodes = await createMissingDiscussionsGraphql({
      repositoryId,
      categoryId,
      drafts: plan.missing,
      token: String(flags.token || process.env.GITHUB_TOKEN || ''),
    });
    discussions = [...discussions, ...createdNodes];
    createdCount = createdNodes.length;
  }

  const generatedAt = typeof flags['generated-at'] === 'string' ? flags['generated-at'] : new Date().toISOString();
  const merged = mergeStatsIntoCatalog(catalogObj, discussions, {
    mode: plan.mode,
    repo: repoSlug,
    generatedAt,
  });

  if (flags['write-catalog'] === true) {
    fs.writeFileSync(catalogPath, JSON.stringify(merged.catalog, null, 2) + '\n', 'utf8');
  }
  if (typeof flags['stats-out'] === 'string' && flags['stats-out'].trim()) {
    const outAbs = path.resolve(flags['stats-out']);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, JSON.stringify(merged.statsJson, null, 2) + '\n', 'utf8');
  }

  process.stdout.write(JSON.stringify({
    ok: true,
    mode: merged.mode,
    totals: merged.statsJson.totals,
    missingDiscussionsCount: plan.missing.length - createdCount,
    createdDiscussionsCount: createdCount,
    missingPreview: plan.missing.slice(0, 5).map((d) => ({ id: d.id, title: d.title })),
    sha256: merged.statsJson.sha256,
  }, null, 2) + '\n');
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  runDiscussionsStatsSyncCli().then(
    (code) => { process.exitCode = code; },
    (err) => {
      process.stdout.write(JSON.stringify({ ok: false, error: err?.message || String(err) }) + '\n');
      process.exitCode = 1;
    },
  );
}
