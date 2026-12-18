import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildExternalSystemInstruction } from '../src/external-chat-backend.js';
import { CODE_ROOT, ensureRuntimeInitialized } from '../src/runtime-paths.js';

const stock = fs.readFileSync(path.join(CODE_ROOT, 'cat-workspace', 'AGENTS.md'), 'utf8').replace(/\r\n/g, '\n');
const legacyStock = stock
  .replace('# QQ 聊天助手', '# QQ 猫猫聊天助手')
  .replace('当前工作区仅用于 QQ 群与私聊中的聊天互动。', '你是运行在 QQ 群与私聊里的 **Gemini 猫系伙伴**。当前工作区是专用的 QQ 聊天隔离沙箱。')
  .replace('1. **未配置角色卡**：自然参与聊天，不另设固定身份、称呼或性格。', '1. **默认身份**：一只住在 QQ 群里的 Gemini 小猫（聪明、懒散、有点傲娇、懂梗、像真人群友一样自然聊天，不要每句硬加“喵～”装客服）。')
  .replace('（标记为「【角色卡】」「【角色卡 —— …】」或 `# 角色卡`）', '（以 `# 角色卡` 开头）');

function seed(t, legacy = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-neutral-default-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaceDir = path.join(root, 'cat-workspace');
  const prompt = path.join(workspaceDir, 'AGENTS.md');
  fs.mkdirSync(workspaceDir);
  if (legacy !== null) fs.writeFileSync(prompt, legacy);
  return { root, workspaceDir, prompt };
}

test('fresh runtime and external API fallback do not force a Gemini cat persona', (t) => {
  const { root, workspaceDir, prompt } = seed(t);
  ensureRuntimeInitialized(root);
  const current = fs.readFileSync(prompt, 'utf8').replace(/\r\n/g, '\n');
  assert.equal(current, stock);
  for (const text of [current, buildExternalSystemInstruction({ workspaceDir }), buildExternalSystemInstruction()]) {
    assert.doesNotMatch(text, /Gemini (?:小猫|猫系)|猫系聊天伙伴/);
    assert.match(text, /不另设固定身份/);
    assert.match(text, /安全红线/);
    assert.match(text, /角色卡/);
  }
});

test('startup replaces the exact old stock prompt and preserves custom role and selection', (t) => {
  assert.equal(createHash('sha256').update(legacyStock).digest('hex'), 'cd3ac4a9039b4b08c296ef3d3560fbc956acd5b9c63d31a22b1d03eea0ac02a6');
  const { root, prompt, workspaceDir } = seed(t, '\uFEFF' + legacyStock.replace(/\n/g, '\r\n'));
  const customCard = path.join(root, 'roles', '我的角色.md');
  const selection = path.join(root, 'state', 'current-role.json');
  fs.mkdirSync(path.dirname(customCard));
  fs.mkdirSync(path.dirname(selection));
  fs.writeFileSync(customCard, '# 我的角色\n保持这份人物设定');
  fs.writeFileSync(selection, '{"role":"我的角色","mode":"active"}');
  ensureRuntimeInitialized(root);
  ensureRuntimeInitialized(root);
  assert.equal(fs.readFileSync(prompt, 'utf8').replace(/\r\n/g, '\n'), stock);
  assert.equal(fs.readFileSync(customCard, 'utf8'), '# 我的角色\n保持这份人物设定');
  assert.equal(fs.readFileSync(selection, 'utf8'), '{"role":"我的角色","mode":"active"}');
  assert.doesNotMatch(buildExternalSystemInstruction({ workspaceDir }), /Gemini (?:小猫|猫系)/);
});

test('a manually edited prompt or an explicitly saved preset is not overwritten', (t) => {
  const custom = legacyStock + '\n管理员自定义人设。\n';
  const manual = seed(t, custom);
  ensureRuntimeInitialized(manual.root);
  assert.equal(fs.readFileSync(manual.prompt, 'utf8'), custom);
  const saved = seed(t, legacyStock);
  const backups = path.join(saved.root, 'state', 'preset-backups');
  fs.mkdirSync(backups, { recursive: true });
  fs.writeFileSync(path.join(backups, 'qq-chat-v2.AGENTS.md.20261217'), '原始设置');
  ensureRuntimeInitialized(saved.root);
  assert.equal(fs.readFileSync(saved.prompt, 'utf8'), legacyStock);
});
