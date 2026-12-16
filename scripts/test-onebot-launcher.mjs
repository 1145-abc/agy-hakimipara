import { assembleConsoleTemplate } from '../src/console-template-assembler.js';
// OneBot 协议端无黑窗后台托管、直聊极速唤醒参数与控制台布局离线单测。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readBridgeSourceTree } from './helpers/read-bridge-source.mjs';
import {
  DEFAULT_ONEBOT_LAUNCHER_CONFIG,
  createOneBotLauncher,
  normalizeOneBotLauncherConfig,
  parseLaunchArgs,
} from '../src/onebot-launcher.js';

test('onebot-launcher: 参数解析与 UNC/控制字符安全过滤', () => {
  assert.deepEqual(
    parseLaunchArgs('--headless --port 3001 --token "my secret" --name \'bot\''),
    ['--headless', '--port', '3001', '--token', 'my secret', '--name', 'bot'],
  );

  const safe = normalizeOneBotLauncherConfig({
    enabled: true,
    executablePath: '\\\\evil-share\\bin\\sl.exe',
    cwd: 'D:\\SnowLuma\n\r',
    args: '  --headless\t--quiet  ',
    autoRestart: false,
  });
  assert.equal(safe.enabled, true);
  assert.equal(safe.executablePath, '');
  assert.equal(safe.cwd, '');
  assert.equal(safe.args, '--headless --quiet');
  assert.equal(safe.autoRestart, false);
  assert.equal(DEFAULT_ONEBOT_LAUNCHER_CONFIG.enabled, false);
});

test('onebot-launcher: 真实后台无黑窗子进程拉起、日志接管与干净停止', async () => {
  let curCfg = {
    enabled: true,
    executablePath: process.execPath,
    args: '-e "console.log(\'SL_BOOT_OK\'); console.error(\'SL_ERR_LINE\'); setInterval(() => {}, 2000);"',
    cwd: os.tmpdir(),
    autoRestart: false,
  };
  const launcher = createOneBotLauncher({
    getConfig: () => curCfg,
  });
  try {
    const started = await launcher.start({ manual: true });
    assert.equal(started.ok, true);
    assert.equal(started.status.running, true);
    assert.ok(started.status.pid > 0);

    // 等待子进程标准输出被接管写入内存环形日志
    let sawBoot = false;
    for (let i = 0; i < 30; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      const logs = launcher.getLogs(20);
      if (logs.some((l) => l.text.includes('SL_BOOT_OK')) && logs.some((l) => l.text.includes('SL_ERR_LINE'))) {
        sawBoot = true;
        break;
      }
    }
    assert.equal(sawBoot, true, '必须实时接管 stdout/stderr 输出到控制台日志');

    const stopped = await launcher.stop();
    assert.equal(stopped.ok, true);
    assert.equal(launcher.getStatus().running, false);

    launcher.clearLogs();
    assert.equal(launcher.getLogs().length, 0);
  } finally {
    await launcher.stop().catch(() => {});
  }
});

test('speed tuning & feedback section position wiring completeness', () => {
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  const lsSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'client-ls-runner.js'), 'utf8');
  const htmlSrc = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));

  assert.match(bridgeSrc, /directBatchWindowMs:\s*500/);
  assert.match(bridgeSrc, /isDirectWake/);
  assert.match(lsSrc, /pollIntervalMs\s*=\s*130/);

  const obsIdx = htmlSrc.indexOf('id="section-observability"');
  const feedbackIdx = htmlSrc.indexOf('id="section-feedback"');
  const engineIdx = htmlSrc.indexOf('id="section-engine"');
  assert.ok(obsIdx > 0 && feedbackIdx > obsIdx && engineIdx > feedbackIdx, '反馈通道卡片应位于实时监控预览之后、模型配置之前');
  assert.match(htmlSrc, /id="section-onboarding-launcher"/);
});
