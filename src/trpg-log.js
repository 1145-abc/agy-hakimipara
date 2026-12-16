/**
 * 海豹核心（SealDice）兼容跑团日志录制与导出引擎 (src/trpg-log.js)
 *
 * - 支持 `.log new [名称]` / `.log on [名称]` / `.log off` / `.log end` / `.log halt` / `.log stat` / `.log list` / `.log get [名称]` / `.log del <名称>`
 * - 自动标记以 `(` 或 `（` 开头的场外发言（`isOoc: true`），导出干净团录时默认过滤场外闲聊
 * - 支持三种标准无损导出格式：
 *   1. `txt`：标准时间戳跑团剧本格式
 *   2. `json`：海豹日志染色器（SealDice LogPainter）兼容 JSON 结构 (`version: 100, items: [...]`)
 *   3. `html`：独立可离线浏览的染色 HTML 跑团记录页
 */

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_LOGS_TOTAL = 120;
const MAX_LINES_PER_LOG = 10_000;
const LOG_ID_RE = /^log_[a-z0-9_]{6,40}$/;

function formatDateTime(ts = Date.now()) {
  const d = new Date(Number(ts) || Date.now());
  const pad = (n) => (n < 10 ? `0${n}` : String(n));
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function defaultLogName(ts = Date.now()) {
  const d = new Date(Number(ts) || Date.now());
  const pad = (n) => (n < 10 ? `0${n}` : String(n));
  return `跑团记录_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function escapeHtml(raw = '') {
  return String(raw ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function isOutOfCharacterLine(text = '') {
  const s = String(text ?? '').trim();
  if (!s) return false;
  return s.startsWith('(') || s.startsWith('（');
}

export function createTrpgLogManager(stateDir) {
  const logsDir = path.join(stateDir, 'trpg-logs');
  const indexFile = path.join(logsDir, 'index.json');
  let indexData = { activeBySession: {}, logs: {} };

  function loadIndex() {
    if (!fs.existsSync(indexFile)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        indexData = {
          activeBySession: parsed.activeBySession && typeof parsed.activeBySession === 'object' ? parsed.activeBySession : {},
          logs: parsed.logs && typeof parsed.logs === 'object' ? parsed.logs : {},
        };
      }
    } catch {}
  }

  function saveIndex() {
    fs.mkdirSync(logsDir, { recursive: true });
    const tmp = `${indexFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(indexData, null, 2), 'utf8');
    fs.renameSync(tmp, indexFile);
  }

  loadIndex();

  function logFilePath(logId) {
    const clean = String(logId || '').trim();
    if (!LOG_ID_RE.test(clean)) throw new Error('非法的跑团日志 ID');
    return path.join(logsDir, `${clean}.jsonl`);
  }

  function pruneOldLogsIfNeeded() {
    const all = Object.values(indexData.logs);
    if (all.length <= MAX_LOGS_TOTAL) return;
    const activeIds = new Set(Object.values(indexData.activeBySession));
    const removable = all
      .filter((l) => !activeIds.has(l.id) && l.status !== 'recording')
      .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
    while (Object.keys(indexData.logs).length > MAX_LOGS_TOTAL && removable.length > 0) {
      const victim = removable.shift();
      delete indexData.logs[victim.id];
      try { fs.rmSync(logFilePath(victim.id), { force: true }); } catch {}
    }
  }

  function listSessionLogs(sessionKey = '') {
    const sk = String(sessionKey || '').trim();
    return Object.values(indexData.logs)
      .filter((l) => !sk || l.sessionKey === sk)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map((l) => ({ ...l, participants: [...(l.participants || [])] }));
  }

  function findLogByNameOrLatest(sessionKey, name = '') {
    const list = listSessionLogs(sessionKey);
    const clean = String(name || '').trim();
    if (!clean) return list[0] || null;
    return list.find((l) => l.name === clean || l.id === clean)
      || list.find((l) => l.name.toLowerCase() === clean.toLowerCase())
      || null;
  }

  function isRecording(sessionKey) {
    const sk = String(sessionKey || '').trim();
    if (!sk) return false;
    const activeId = indexData.activeBySession[sk];
    if (!activeId) return false;
    const meta = indexData.logs[activeId];
    return Boolean(meta && meta.status === 'recording');
  }

  function getActiveLog(sessionKey) {
    const sk = String(sessionKey || '').trim();
    const activeId = sk ? indexData.activeBySession[sk] : '';
    const meta = activeId ? indexData.logs[activeId] : null;
    return meta && meta.status === 'recording' ? { ...meta, participants: [...(meta.participants || [])] } : null;
  }

  function createAndStartLog(sessionKey, rawName = '', nowMs = Date.now()) {
    const sk = String(sessionKey || '').trim();
    if (!sk) throw new Error('sessionKey 不能为空');
    const cleanName = String(rawName || '').trim().slice(0, 48) || defaultLogName(nowMs);

    // 若同名未完结日志已存在，拒绝覆盖提示用 .log on
    const dup = listSessionLogs(sk).find((l) => l.name === cleanName);
    if (dup) {
      throw new Error(`本会话已存在同名日志「${cleanName}」，如需继续录制请发 .log on ${cleanName}`);
    }

    // 暂停当前正在录制的旧日志
    const prevId = indexData.activeBySession[sk];
    if (prevId && indexData.logs[prevId] && indexData.logs[prevId].status === 'recording') {
      indexData.logs[prevId].status = 'paused';
      indexData.logs[prevId].updatedAt = nowMs;
    }

    const hash = createHash('sha1').update(`${sk}:${cleanName}:${nowMs}`).digest('hex').slice(0, 6);
    const id = `log_${nowMs.toString(36)}_${hash}_${randomBytes(2).toString('hex')}`;
    const meta = {
      id,
      name: cleanName,
      sessionKey: sk,
      status: 'recording',
      createdAt: nowMs,
      updatedAt: nowMs,
      endedAt: 0,
      lineCount: 0,
      diceCount: 0,
      oocCount: 0,
      participants: [],
    };
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(logFilePath(id), '', 'utf8');
    indexData.logs[id] = meta;
    indexData.activeBySession[sk] = id;
    pruneOldLogsIfNeeded();
    saveIndex();
    return { ...meta };
  }

  function resumeLog(sessionKey, rawName = '', nowMs = Date.now()) {
    const sk = String(sessionKey || '').trim();
    const cleanName = String(rawName || '').trim();
    let target = findLogByNameOrLatest(sk, cleanName);
    if (!target) {
      return { created: true, log: createAndStartLog(sk, cleanName, nowMs) };
    }
    const prevId = indexData.activeBySession[sk];
    if (prevId && prevId !== target.id && indexData.logs[prevId]?.status === 'recording') {
      indexData.logs[prevId].status = 'paused';
      indexData.logs[prevId].updatedAt = nowMs;
    }
    const rec = indexData.logs[target.id];
    rec.status = 'recording';
    rec.updatedAt = nowMs;
    indexData.activeBySession[sk] = rec.id;
    saveIndex();
    return { created: false, log: { ...rec, participants: [...(rec.participants || [])] } };
  }

  function pauseLog(sessionKey, nowMs = Date.now()) {
    const sk = String(sessionKey || '').trim();
    const activeId = indexData.activeBySession[sk];
    if (!activeId || !indexData.logs[activeId]) return null;
    const rec = indexData.logs[activeId];
    rec.status = 'paused';
    rec.updatedAt = nowMs;
    delete indexData.activeBySession[sk];
    saveIndex();
    return { ...rec, participants: [...(rec.participants || [])] };
  }

  function endLog(sessionKey, nowMs = Date.now()) {
    const sk = String(sessionKey || '').trim();
    const activeId = indexData.activeBySession[sk];
    const rec = (activeId && indexData.logs[activeId]) || findLogByNameOrLatest(sk, '');
    if (!rec || rec.status === 'ended') return null;
    const live = indexData.logs[rec.id];
    live.status = 'ended';
    live.updatedAt = nowMs;
    live.endedAt = nowMs;
    if (indexData.activeBySession[sk] === live.id) {
      delete indexData.activeBySession[sk];
    }
    saveIndex();
    return { ...live, participants: [...(live.participants || [])] };
  }

  function deleteLog(logIdOrName, sessionKey = '') {
    const clean = String(logIdOrName || '').trim();
    if (!clean) return { ok: false, error: '请指定要删除的日志名称或 ID' };
    const target = LOG_ID_RE.test(clean) && indexData.logs[clean]
      ? indexData.logs[clean]
      : findLogByNameOrLatest(sessionKey, clean);
    if (!target || (sessionKey && target.sessionKey !== sessionKey)) {
      return { ok: false, error: `未找到日志「${clean}」` };
    }
    if (target.status === 'recording' || indexData.activeBySession[target.sessionKey] === target.id) {
      return { ok: false, error: `日志「${target.name}」正在录制中，请先发 .log off 或 .log end 停止录制后再删除` };
    }
    delete indexData.logs[target.id];
    try { fs.rmSync(logFilePath(target.id), { force: true }); } catch {}
    saveIndex();
    return { ok: true, deleted: target };
  }

  function recordLine(sessionKey, {
    sender = '',
    userId = '',
    text = '',
    isDice = false,
    isBot = false,
    nowMs = Date.now(),
  } = {}) {
    const sk = String(sessionKey || '').trim();
    const activeId = sk ? indexData.activeBySession[sk] : '';
    const rec = activeId ? indexData.logs[activeId] : null;
    if (!rec || rec.status !== 'recording') return false;
    const cleanText = String(text ?? '').trim();
    if (!cleanText) return false;
    // 不把 .log 自身控制指令写进跑团剧本
    if (/^[.。]\s*log(?:\s|$)/i.test(cleanText)) return false;
    if (rec.lineCount >= MAX_LINES_PER_LOG) return false;

    const isOoc = !isDice && isOutOfCharacterLine(cleanText);
    const cleanSender = String(sender || userId || '调查员').trim().slice(0, 40);
    const entry = {
      ts: Number(nowMs) || Date.now(),
      sender: cleanSender,
      userId: String(userId || '').trim().slice(0, 32),
      text: cleanText.slice(0, 2000),
      isDice: Boolean(isDice),
      isBot: Boolean(isBot),
      isOoc,
    };

    fs.mkdirSync(logsDir, { recursive: true });
    fs.appendFileSync(logFilePath(rec.id), `${JSON.stringify(entry)}\n`, 'utf8');

    rec.lineCount += 1;
    if (entry.isDice) rec.diceCount += 1;
    if (entry.isOoc) rec.oocCount += 1;
    rec.updatedAt = entry.ts;
    if (!entry.isBot && cleanSender && !rec.participants.includes(cleanSender) && rec.participants.length < 30) {
      rec.participants.push(cleanSender);
    }
    saveIndex();
    return true;
  }

  function readLogEntries(logId) {
    const fp = logFilePath(logId);
    if (!fs.existsSync(fp)) return [];
    const lines = fs.readFileSync(fp, 'utf8').split('\n').filter(Boolean);
    const out = [];
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object') out.push(obj);
      } catch {}
    }
    return out;
  }

  function exportLog(logId, { format = 'txt', includeOoc = false } = {}) {
    const meta = indexData.logs[String(logId || '').trim()];
    if (!meta) throw new Error('未找到对应的跑团日志');
    const rawEntries = readLogEntries(meta.id);
    const entries = includeOoc ? rawEntries : rawEntries.filter((e) => !e.isOoc);
    const fmt = String(format || 'txt').trim().toLowerCase();

    if (fmt === 'json') {
      const payload = {
        version: 100,
        id: meta.id,
        name: meta.name,
        sessionKey: meta.sessionKey,
        createdAt: meta.createdAt,
        updatedAt: meta.updatedAt,
        items: entries.map((e) => ({
          nickname: e.sender,
          IMUserId: e.userId || (e.isBot ? 'bot' : '0'),
          time: Math.floor((Number(e.ts) || Date.now()) / 1000),
          message: e.text,
          isDice: Boolean(e.isDice),
          isOoc: Boolean(e.isOoc),
        })),
      };
      return {
        meta,
        format: 'json',
        mimeType: 'application/json; charset=utf-8',
        fileName: `${meta.name}.sealdice.json`,
        content: JSON.stringify(payload, null, 2),
      };
    }

    if (fmt === 'html') {
      const palette = ['#2563eb', '#0891b2', '#7c3aed', '#059669', '#d97706', '#db2777'];
      const colorBySender = new Map();
      const colorOf = (e) => {
        if (e.isDice) return '#64748b';
        if (e.isOoc) return '#94a3b8';
        if (!colorBySender.has(e.sender)) {
          colorBySender.set(e.sender, palette[colorBySender.size % palette.length]);
        }
        return colorBySender.get(e.sender);
      };
      const rowsHtml = entries.map((e) => {
        const col = colorOf(e);
        const cls = e.isDice ? 'line dice' : (e.isOoc ? 'line ooc' : 'line');
        return `<div class="${cls}"><span class="ts">[${escapeHtml(formatDateTime(e.ts).slice(11))}]</span> <strong style="color:${col}">&lt;${escapeHtml(e.sender)}&gt;</strong> <span class="txt">${escapeHtml(e.text)}</span></div>`;
      }).join('\n');
      const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(meta.name)} - 跑团日志</title>
<style>
body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;max-width:860px;margin:32px auto;padding:0 20px;line-height:1.7;color:#1e293b;background:#f8fafc}
h1{font-size:22px;margin-bottom:4px}.sub{color:#64748b;font-size:13px;margin-bottom:20px}
.box{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:18px 22px}
.line{margin:6px 0;white-space:pre-wrap;word-break:break-word}.ts{color:#94a3b8;font-size:12px;font-family:ui-monospace,monospace}
.dice{background:#f1f5f9;border-radius:6px;padding:4px 8px;font-size:13.5px}.ooc{opacity:.65;font-style:italic}
</style></head><body>
<h1>${escapeHtml(meta.name)}</h1>
<div class="sub">会话：${escapeHtml(meta.sessionKey)} · 共 ${entries.length} 条记录（掷骰 ${meta.diceCount} 次）· 导出时间 ${escapeHtml(formatDateTime())}</div>
<div class="box">${rowsHtml || '<div class="sub">暂无记录</div>'}</div>
</body></html>`;
      return {
        meta,
        format: 'html',
        mimeType: 'text/html; charset=utf-8',
        fileName: `${meta.name}.html`,
        content: html,
      };
    }

    const header = [
      `=== 跑团日志：${meta.name} ===`,
      `会话：${meta.sessionKey} | 创建：${formatDateTime(meta.createdAt)} | 共 ${entries.length} 行（含检定 ${meta.diceCount} 次）`,
      `参与者：${(meta.participants || []).join('、') || '暂无'}`,
      '========================================',
      '',
    ];
    const bodyLines = entries.map((e) => `[${formatDateTime(e.ts)}] <${e.sender}> ${e.text}`);
    return {
      meta,
      format: 'txt',
      mimeType: 'text/plain; charset=utf-8',
      fileName: `${meta.name}.txt`,
      content: [...header, ...bodyLines].join('\n'),
    };
  }

  function formatStatSummary(meta) {
    const rpLines = Math.max(0, (meta.lineCount || 0) - (meta.oocCount || 0));
    const statusLabel = meta.status === 'recording' ? '录制中' : (meta.status === 'paused' ? '已暂停' : '已完结');
    return [
      `📖 日志「${meta.name}」[${statusLabel}]`,
      `• 记录行数：共 ${meta.lineCount} 行（正文/检定 ${rpLines} 行，场外括号 ${meta.oocCount} 行，掷骰 ${meta.diceCount} 次）`,
      `• 参与角色：${(meta.participants || []).join('、') || '暂无'}`,
      `• 时间跨度：${formatDateTime(meta.createdAt)} ~ ${formatDateTime(meta.updatedAt)}`,
    ].join('\n');
  }

  function handleLogCommand(restRaw = '', { sessionKey = '', nowMs = Date.now() } = {}) {
    const rest = String(restRaw || '').trim();
    const [subRaw, ...tailParts] = rest.split(/\s+/);
    const sub = String(subRaw || '').toLowerCase();
    const arg = tailParts.join(' ').trim();

    if (!sub || sub === 'help') {
      const active = getActiveLog(sessionKey);
      return {
        handled: true,
        publicReply: [
          `📖 海豹兼容跑团日志指令（当前状态：${active ? `正在录制「${active.name}」，已录 ${active.lineCount} 行` : '未在录制'}）：`,
          '• .log new [日志名]：新建日志并立即开始录制（自动过滤括号开头的场外闲聊）',
          '• .log off / .log on [日志名]：暂停录制 / 继续录制',
          '• .log end：结束当前团录并生成统计摘要（可在控制台一键下载 TXT / 海豹染色器 JSON / HTML）',
          '• .log stat / .log list / .log get [日志名] / .log del <日志名>：查看统计、列表、预览与删除',
        ].join('\n'),
      };
    }

    if (sub === 'new') {
      try {
        const created = createAndStartLog(sessionKey, arg, nowMs);
        return {
          handled: true,
          publicReply: `🎬 已新建并开启跑团日志录制：「${created.name}」\n（以括号 ( 或 （ 开头的场外话将在导出干净剧本时自动过滤；发送 .log off 暂停，.log end 完结导出）`,
        };
      } catch (err) {
        return { handled: true, publicReply: `⚠️ ${err?.message ?? String(err)}` };
      }
    }

    if (sub === 'on') {
      try {
        const res = resumeLog(sessionKey, arg, nowMs);
        return {
          handled: true,
          publicReply: res.created
            ? `🎬 已新建并开始录制跑团日志：「${res.log.name}」`
            : `▶️ 已继续录制跑团日志：「${res.log.name}」（当前累计 ${res.log.lineCount} 行）`,
        };
      } catch (err) {
        return { handled: true, publicReply: `⚠️ ${err?.message ?? String(err)}` };
      }
    }

    if (sub === 'off' || sub === 'halt') {
      const paused = pauseLog(sessionKey, nowMs);
      if (!paused) {
        return { handled: true, publicReply: '⚠️ 当前没有正在录制的跑团日志（发送 .log new 可新建录制）。' };
      }
      return {
        handled: true,
        publicReply: `⏸ 已暂停跑团日志「${paused.name}」（已保存 ${paused.lineCount} 行，发 .log on 可继续录制）。`,
      };
    }

    if (sub === 'end') {
      const ended = endLog(sessionKey, nowMs);
      if (!ended) {
        return { handled: true, publicReply: '⚠️ 当前会话没有可完结的跑团日志。' };
      }
      return {
        handled: true,
        publicReply: `🏁 跑团日志已完结归档！\n${formatStatSummary(ended)}\n👉 打开控制台「发言模式 → TRPG 跑团骰娘 → 跑团日志管理」即可一键导出 TXT 剧本、海豹染色器 JSON 或染色 HTML。`,
      };
    }

    if (sub === 'stat') {
      const target = getActiveLog(sessionKey) || findLogByNameOrLatest(sessionKey, arg);
      if (!target) {
        return { handled: true, publicReply: '📖 本会话暂无跑团日志记录，发送 .log new [名称] 即可开始录制。' };
      }
      return { handled: true, publicReply: formatStatSummary(target) };
    }

    if (sub === 'list') {
      const list = listSessionLogs(sessionKey);
      if (!list.length) {
        return { handled: true, publicReply: '📖 本会话暂无跑团日志记录，发送 .log new [名称] 开始录制。' };
      }
      const rows = list.slice(0, 15).map((l, idx) => {
        const st = l.status === 'recording' ? '🟢录制中' : (l.status === 'paused' ? '⏸已暂停' : '🏁已完结');
        return `${idx + 1}. [${st}] ${l.name}（${l.lineCount} 行 / 掷骰 ${l.diceCount} 次）`;
      });
      return {
        handled: true,
        publicReply: `📖 本会话跑团日志列表（共 ${list.length} 份）：\n${rows.join('\n')}`,
      };
    }

    if (sub === 'get') {
      const target = findLogByNameOrLatest(sessionKey, arg);
      if (!target) {
        return { handled: true, publicReply: `⚠️ 未找到跑团日志${arg ? `「${arg}」` : ''}。` };
      }
      const entries = readLogEntries(target.id).filter((e) => !e.isOoc).slice(-8);
      const preview = entries.length
        ? entries.map((e) => `[${formatDateTime(e.ts).slice(11)}] <${e.sender}> ${e.text.slice(0, 80)}`).join('\n')
        : '（暂无非场外正文记录）';
      return {
        handled: true,
        publicReply: `${formatStatSummary(target)}\n--- 最近片段预览 ---\n${preview}\n（完整 TXT / 海豹染色 JSON / HTML 请在控制台跑团面板一键下载）`,
      };
    }

    if (sub === 'del' || sub === 'rm' || sub === 'delete') {
      const res = deleteLog(arg, sessionKey);
      if (!res.ok) return { handled: true, publicReply: `⚠️ ${res.error}` };
      return { handled: true, publicReply: `🗑️ 已删除跑团日志「${res.deleted.name}」。` };
    }

    return { handled: true, publicReply: '⚠️ 未知 .log 子命令，发送 .log help 查看用法。' };
  }

  return {
    logsDir,
    isRecording,
    getActiveLog,
    listLogs: listSessionLogs,
    createAndStartLog,
    resumeLog,
    pauseLog,
    endLog,
    deleteLog,
    recordLine,
    readLogEntries,
    exportLog,
    handleLogCommand,
  };
}
