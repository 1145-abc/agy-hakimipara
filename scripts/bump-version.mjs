#!/usr/bin/env node
/**
 * 维护者一键升级插件版本号工具 (scripts/bump-version.mjs)
 *
 * 支持正式版与 Beta 尝鲜预发布版本号：
 *   npm run bump -- 3.3            （自动规范化为 SemVer 3.3.0，界面显示 v3.3）
 *   npm run bump -- 3.3.1          （界面显示 v3.3.1）
 *   npm run bump -- 3.3.0-beta.1   （或 3.3-beta.1，自动规范化为 3.3.0-beta.1）
 *   npm run bump:beta              （自动从 3.2.0 -> 3.3.0-beta.1，或从 3.3.0-beta.1 -> 3.3.0-beta.2）
 *   npm run bump -- --release      （将当前 3.3.0-beta.N 一键转正为 3.3.0）
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { formatDisplayVersion } from '../src/self-updater.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(__dirname, '..');

/**
 * 解析并计算下一个规范化 SemVer 版本号
 * @param {string} rawArg 命令行传入参数，如 "3.3"、"3.3.0-beta.1"、"--beta"、"--release"
 * @param {string} currentVersion 当前 package.json 版本号
 */
export function resolveNextSemver(rawArg, currentVersion = '3.2.0') {
  const arg = String(rawArg || '').trim();
  const curClean = String(currentVersion || '3.2.0').trim().replace(/^v/i, '').split('+')[0];
  const curMatch = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(curClean);
  const curMajor = curMatch ? Number(curMatch[1]) : 3;
  const curMinor = curMatch ? Number(curMatch[2]) : 2;
  const curPatch = curMatch ? Number(curMatch[3]) : 0;
  const curPre = curMatch?.[4] || '';

  if (arg === '--beta' || arg === 'beta') {
    const preMatch = /^beta(?:\.(\d+))?$/i.exec(curPre);
    if (preMatch) {
      const nextN = (Number(preMatch[1]) || 1) + 1;
      return `${curMajor}.${curMinor}.${curPatch}-beta.${nextN}`;
    }
    if (curPre) {
      return `${curMajor}.${curMinor}.${curPatch}-beta.1`;
    }
    return `${curMajor}.${curMinor + 1}.0-beta.1`;
  }

  if (arg === '--release' || arg === 'release') {
    if (curPre) {
      return `${curMajor}.${curMinor}.${curPatch}`;
    }
    return `${curMajor}.${curMinor + 1}.0`;
  }

  const clean = arg.replace(/^v/i, '');
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*))?$/.exec(clean);
  if (!m) return '';
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = m[3] !== undefined ? Number(m[3]) : 0;
  const pre = m[4] ? `-${m[4]}` : '';
  return `${major}.${minor}.${patch}${pre}`;
}

export function bumpProjectVersion(semver, root = defaultRoot) {
  const display = formatDisplayVersion(semver);

  for (const fn of ['package.json', 'plugin.json']) {
    const p = path.join(root, fn);
    if (!fs.existsSync(p)) continue;
    const obj = JSON.parse(fs.readFileSync(p, 'utf8'));
    obj.version = semver;
    fs.writeFileSync(p, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  }

  const lockPath = path.join(root, 'package-lock.json');
  if (fs.existsSync(lockPath)) {
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    lock.version = semver;
    if (lock.packages && lock.packages['']) lock.packages[''].version = semver;
    fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
  }

  const mcpAppPath = path.join(root, 'src', 'mcp-console-app.js');
  if (fs.existsSync(mcpAppPath)) {
    let code = fs.readFileSync(mcpAppPath, 'utf8');
    code = code.replace(/(name:\s*'agy-hakimipara-console',\s*version:\s*')[^']+(')/, `$1${semver}$2`);
    code = code.replace(/(new AppClass\(\{\s*name:\s*'AGY哈基米控制台',\s*version:\s*')[^']+(')/, `$1${semver}$2`);
    fs.writeFileSync(mcpAppPath, code, 'utf8');
  }

  for (const [rel, name] of [
    ['src/mcp-host-server.js', 'onebot-host'],
    ['src/mcp-onebot-safe.js', 'onebot-safe'],
  ]) {
    const fp = path.join(root, rel);
    if (fs.existsSync(fp)) {
      let code = fs.readFileSync(fp, 'utf8');
      code = code.replace(new RegExp(`(new McpServer\\(\\{\\s*name:\\s*'${name}',\\s*version:\\s*')[^']+(')`), `$1${semver}$2`);
      fs.writeFileSync(fp, code, 'utf8');
    }
  }

  const webSearchPath = path.join(root, 'src', 'web-search.js');
  if (fs.existsSync(webSearchPath)) {
    let code = fs.readFileSync(webSearchPath, 'utf8');
    code = code.replace(/(agy-hakimi-web-search\/)[0-9A-Za-z.-]+/g, `$1${semver}`);
    fs.writeFileSync(webSearchPath, code, 'utf8');
  }

  const replaceHtmlVersionBadges = (html) => html
    .replace(/(id="brandVerBadge">)v[0-9A-Za-z.·β-]+(<\/span>)/g, `$1v${display}$2`)
    .replace(/(id="updateBtnLabel">)(?:⬆\s*)?v[0-9A-Za-z.·β-]+(<\/span>)/g, `$1v${display}$2`)
    .replace(/(id="footerVerBadge">)v[0-9A-Za-z.·β-]+(<\/b>)/g, `$1v${display}$2`);

  const consoleHtmlPath = path.join(root, 'public', 'console.html');
  if (fs.existsSync(consoleHtmlPath)) {
    fs.writeFileSync(consoleHtmlPath, replaceHtmlVersionBadges(fs.readFileSync(consoleHtmlPath, 'utf8')), 'utf8');
  }

  const partialsDir = path.join(root, 'public', 'partials');
  if (fs.existsSync(partialsDir)) {
    for (const fn of fs.readdirSync(partialsDir).filter((n) => n.endsWith('.html'))) {
      const fp = path.join(partialsDir, fn);
      const orig = fs.readFileSync(fp, 'utf8');
      const next = replaceHtmlVersionBadges(orig);
      if (next !== orig) fs.writeFileSync(fp, next, 'utf8');
    }
  }

  const readmePath = path.join(root, 'README.md');
  if (fs.existsSync(readmePath)) {
    let md = fs.readFileSync(readmePath, 'utf8');
    const shieldDisplay = display.replace(/-/g, '--');
    md = md.replace(/version-v[0-9A-Za-z._-]+-blue/g, `version-v${shieldDisplay}-blue`);
    md = md.replace(/当前版本：v[0-9A-Za-z.-]+/g, `当前版本：v${display}`);
    fs.writeFileSync(readmePath, md, 'utf8');
  }

  return { semver, display };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const pkg = JSON.parse(fs.readFileSync(path.join(defaultRoot, 'package.json'), 'utf8'));
  const semver = resolveNextSemver(process.argv[2], pkg?.version || '3.2.0');
  if (!semver) {
    console.error('用法: npm run bump -- <版本号 | --beta | --release> （例如: npm run bump -- 3.3、npm run bump -- 3.3.0-beta.1 或 npm run bump:beta）');
    process.exit(1);
  }
  const { display } = bumpProjectVersion(semver, defaultRoot);
  console.log(`[bump] ✅ 已将全项目版本号同步升级为: v${display} (SemVer: ${semver})`);
}
