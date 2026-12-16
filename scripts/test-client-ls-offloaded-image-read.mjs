/**
 * Regression test for client-ls offloaded MCP image reading:
 * - Commit 2e992ff added a blanket `禁调 read_file` instruction in client-ls prompts to avoid permission popups on `media-cache`.
 * - Antigravity client-ls offloads MCP `{ type: "image" }` blocks to `[Resource offloaded to file:///.../brain/<convId>/.system_generated/steps/<N>/media_<M>.ext]`,
 *   requiring `read_file` on that session-scoped path to inspect the pixels.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildFirstTurnSystemEnvelope, buildFollowUpEnvelope } from '../src/client-ls-runner.js';
import { decide as guardDecide } from '../cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

test('client-ls prompts allow conditional read_file on offloaded MCP media_* without blanket ban', () => {
  const sample = '【会话令牌】tok-sample\n\n用户消息：看看这张图';
  const firstEnv = buildFirstTurnSystemEnvelope('', sample);
  const followEnv = buildFollowUpEnvelope(sample);

  assert.ok(firstEnv.includes('qq_get_message_images'));
  assert.ok(firstEnv.includes('offloaded'));
  assert.ok(firstEnv.includes('read_file'));
  assert.ok(firstEnv.includes('media_*'));
  assert.equal(firstEnv.includes('只用此工具，禁调 `read_file`'), false);

  assert.ok(followEnv.includes('qq_get_message_images'));
  assert.ok(followEnv.includes('offloaded'));
  assert.ok(followEnv.includes('read_file'));
  assert.ok(followEnv.includes('media_*'));
  assert.equal(followEnv.includes('只用 qq_get_message_images（禁调 read_file）'), false);

  assert.ok(firstEnv.length - sample.length < 1200);
  assert.ok(followEnv.length - sample.length < 400);
});

test('isClientLsVisionMode snapshot hint keeps media-cache banned while allowing offloaded media_* read_file', () => {
  const queueSrc = fs.readFileSync(
    path.join(ROOT, 'src', 'bridge', 'qq-send-chain-and-prompt-queue.js'),
    'utf8',
  );
  const blockStart = queueSrc.indexOf('const isClientLsVisionMode');
  assert.ok(blockStart >= 0, 'isClientLsVisionMode block must exist');
  const blockSlice = queueSrc.slice(blockStart, blockStart + 1200);
  assert.match(blockSlice, /qq_get_message_images/);
  assert.match(blockSlice, /\[Resource offloaded to \.\.\.\]/);
  assert.match(blockSlice, /read_file/);
  assert.match(blockSlice, /media_\*/);
  assert.match(blockSlice, /禁调 read_file 读 media-cache/);
});

test('guard-hook.mjs isolates offloaded media_* read_file strictly to current conversationId', () => {
  const convA = '11111111-2222-3333-4444-555555555555';
  const convB = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const ownOffloaded = path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'brain',
    convA,
    '.system_generated',
    'steps',
    '10',
    'media_0.jpg',
  );
  const crossOffloaded = path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'brain',
    convB,
    '.system_generated',
    'steps',
    '10',
    'media_0.jpg',
  );

  assert.equal(
    guardDecide({
      conversationId: convA,
      toolCall: { name: 'read_file', args: { Path: ownOffloaded } },
    }).decision,
    'allow',
  );
  assert.equal(
    guardDecide({
      conversationId: convA,
      toolCall: { name: 'read_file', args: { Path: crossOffloaded } },
    }).decision,
    'deny',
  );
});
