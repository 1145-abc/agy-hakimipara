import fs from 'node:fs';
import path from 'node:path';

const PRE_ENTRY_BRIDGE_MODULES = [
  'aux-runtime-wiring.js',
];

const CANONICAL_BRIDGE_MODULES = [
  'bootstrap-fs-and-lock.js',
  'role-preset-files.js',
  'config-and-token-guard.js',
  'sticker-library-runtime.js',
  'voice-and-music-runtime.js',
  'v2-media-and-voice-actions.js',
  'sticker-collect-and-notes.js',
  'slang-runtime.js',
  'delivery-cursors.js',
  'companion-and-slow-runtime.js',
  'session-registry.js',
  'outbound-reply-pipeline.js',
  'bili-poll-runtime.js',
  'bili-and-reminder-scheduler.js',
  'token-and-mode-lifecycle.js',
  'contacts-and-session-runner.js',
  'console-shell.js',
  'console-server-runtime.js',
  'burst-and-v2-sender.js',
  'media-pipeline.js',
  'social-v1-engine.js',
  'social-v2-wake-and-role-helpers.js',
  'simple-question-budget.js',
  'owner-proactive-scheduler.js',
  'social-v2-persistence.js',
  'qq-send-chain-and-prompt-queue.js',
  'group-member-reply-resolver.js',
  'audit-and-tool-log.js',
  'social-v2-snapshot-and-notices.js',
  'wake-scheduler-runtime.js',
  'wake-prompt-and-scheduler.js',
  'incoming-command-and-chat-handler.js',
  'mux-pending-and-notices.js',
  'mux-and-notice-runtime.js',
  'lifecycle-and-whale-wiring.js',
];

export function readBridgeSourceTree(rootDir = process.cwd()) {
  const srcDir = path.join(rootDir, 'src');
  const bridgeEntry = fs.readFileSync(path.join(srcDir, 'bridge.js'), 'utf8');
  const bridgeModDir = path.join(srcDir, 'bridge');
  if (!fs.existsSync(bridgeModDir)) return bridgeEntry;

  const seen = new Set();
  const chunks = [];
  for (const name of PRE_ENTRY_BRIDGE_MODULES) {
    const full = path.join(bridgeModDir, name);
    if (fs.existsSync(full)) {
      seen.add(name);
      chunks.push(fs.readFileSync(full, 'utf8'));
    }
  }
  chunks.push(bridgeEntry);
  for (const name of CANONICAL_BRIDGE_MODULES) {
    const full = path.join(bridgeModDir, name);
    if (fs.existsSync(full)) {
      seen.add(name);
      chunks.push(fs.readFileSync(full, 'utf8'));
    }
  }
  for (const name of fs.readdirSync(bridgeModDir).sort()) {
    if (!name.endsWith('.js') || seen.has(name)) continue;
    chunks.push(fs.readFileSync(path.join(bridgeModDir, name), 'utf8'));
  }
  return chunks.join('\n');
}
