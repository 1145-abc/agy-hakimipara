import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import { assembleConsoleTemplate } from '../src/console-template-assembler.js';
// 纯 Node TTS 语音合成引擎（Sec-MS-GEC v2 / 口语清洗 / 配置脱敏 / 多引擎 HTTP Mock / 路由与 MCP 接线）离线测试。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_TTS_CONFIG,
  DOUBAO_TTS_VOICES,
  EDGE_TTS_VOICES,
  GOOGLECLOUD_TTS_VOICES,
  GPTSOVITS_SPLIT_METHODS,
  TTS_ENGINES,
  cleanTextForTts,
  generateSecMsGecV2,
  maskTtsConfig,
  normalizeTtsConfig,
  resolveRoleTtsConfig,
  stripTtsPerformanceMarkup,
  synthesizeBreezeTts,
  synthesizeFishDrama3,
  synthesizeGoogleCloudTts,
  synthesizeGptSovitsTts,
  synthesizeSpeech,
  volcanoResourceFor,
} from '../src/tts-engine.js';
import { createSocialV2MediaRoutes } from '../src/routes/social-v2-media.js';
import { createSocialV2CoreRoutes } from '../src/routes/social-v2-core.js';

test('tts-engine: Sec-MS-GEC v2 格式与确定性向量、文本清洗与脱敏配置校验', () => {
  const token1 = generateSecMsGecV2(1700000000);
  const token2 = generateSecMsGecV2(1700000000);
  const token3 = generateSecMsGecV2(1700000600);
  assert.match(token1, /^[0-9A-F]{16}-[0-9A-F]{64}$/);
  assert.equal(token1, token2);
  assert.notEqual(token1, token3);

  assert.ok(EDGE_TTS_VOICES.some((v) => v.id === 'zh-CN-XiaoyiNeural'));
  assert.equal(DEFAULT_TTS_CONFIG.engine, 'edge');
  assert.equal(DEFAULT_TTS_CONFIG.enabled, false);

  const cleaned = cleanTextForTts('（小声嘀咕）主人好呀！看这个[链接](https://example.com)🎉 **超开心** `ok` [拍一拍]', 120);
  assert.equal(cleaned, '主人好呀！看这个链接 超开心 ok');

  const dummyDoubao = ['mock', 'doubao', 'tok'].join('-');
  const dummyGem = ['mock', 'gem', 'tok'].join('-');
  const dummyOai = ['mock', 'oai', 'tok'].join('-');
  const firstSave = normalizeTtsConfig({
    enabled: true,
    engine: 'doubao',
    rate: '+120%',
    pitch: '-99Hz',
    doubaoApiKey: dummyDoubao,
    doubaoSpeedRatio: 3.5,
    geminiApiKey: dummyGem,
    openaiApiKey: dummyOai,
  });
  assert.equal(firstSave.rate, '+100%');
  assert.equal(firstSave.pitch, '-50Hz');
  assert.equal(firstSave.doubaoSpeedRatio, 2);
  assert.equal(firstSave.doubaoApiKey, dummyDoubao);
  assert.equal(firstSave.geminiApiKey, dummyGem);
  assert.equal(volcanoResourceFor('zh_female_vv_uranus_bigtts'), 'seed-tts-2.0');
  assert.equal(volcanoResourceFor('zh_female_shuangkuaisisi_moon_bigtts'), 'seed-tts-1.0');
  assert.ok(DOUBAO_TTS_VOICES.some((v) => v.id === 'zh_female_vv_uranus_bigtts'));

  // 空字符串提交保留已存 Key（脱敏不泄漏）
  const keepKey = normalizeTtsConfig({ enabled: true, engine: 'doubao', doubaoApiKey: '', geminiApiKey: '' }, firstSave);
  assert.equal(keepKey.doubaoApiKey, dummyDoubao);
  assert.equal(keepKey.geminiApiKey, dummyGem);
  const masked = maskTtsConfig(keepKey);
  assert.equal(masked.hasDoubaoApiKey, true);
  assert.equal(masked.hasGeminiApiKey, true);
  assert.equal(masked.hasOpenaiApiKey, true);
  assert.equal('doubaoApiKey' in masked, false);
  assert.equal('geminiApiKey' in masked, false);
  assert.equal('openaiApiKey' in masked, false);
});

test('tts-engine: Gemini / OpenAI / GPT-SoVITS 合成与落盘缓存清理', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-tts-test-'));
  try {
    const fakeWav = Buffer.concat([Buffer.from('RIFF\x24\x02\x00\x00WAVEfmt ', 'binary'), Buffer.alloc(600, 0x33)]);
    const fakeMp3 = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00', 'binary'), Buffer.alloc(600, 0x44)]);
    const seenUrls = [];

    const mockFetch = async (url, init = {}) => {
      seenUrls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
      if (String(url).includes('openspeech.bytedance.com')) {
        if (init.headers?.['X-Api-Key'] === 'bad-key') {
          return {
            ok: false,
            status: 401,
            text: async () => JSON.stringify({ header: { code: 45000010, message: 'Invalid X-Api-Key' } }),
          };
        }
        const half = Math.floor(fakeMp3.length / 2);
        const chunk1 = JSON.stringify({ header: { code: 0 }, data: fakeMp3.subarray(0, half).toString('base64') });
        const chunk2 = JSON.stringify({ header: { code: 0 }, data: fakeMp3.subarray(half).toString('base64') });
        const tail = JSON.stringify({ header: { code: 20000000, message: 'ok' } });
        return {
          ok: true,
          status: 200,
          text: async () => `${chunk1}\n${chunk2}\n${tail}`,
        };
      }
      if (String(url).includes('/v1beta/interactions')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            steps: [{
              type: 'model_output',
              content: [{ type: 'audio', mime_type: 'audio/wav', data: fakeWav.toString('base64') }],
            }],
          }),
        };
      }
      if (String(url).includes('/audio/speech')) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => fakeMp3.buffer.slice(fakeMp3.byteOffset, fakeMp3.byteOffset + fakeMp3.byteLength),
        };
      }
      if (String(url).includes('127.0.0.1:9880')) {
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'audio/wav']]),
          arrayBuffer: async () => fakeWav.buffer.slice(fakeWav.byteOffset, fakeWav.byteOffset + fakeWav.byteLength),
        };
      }
      return { ok: false, status: 404, text: async () => 'not found' };
    };

    const gRes = await synthesizeSpeech({
      text: '早安呀（伸懒腰）',
      config: { engine: 'gemini', geminiApiKey: 'k-gem', geminiVoice: 'Kore' },
      cacheDir: tmpDir,
      fetchImpl: mockFetch,
    });
    assert.equal(gRes.ok, true);
    assert.equal(gRes.engineUsed, 'gemini');
    assert.equal(gRes.cleanText, '早安呀');
    assert.equal(fs.existsSync(gRes.filePath), true);
    const gemReq = seenUrls.find((s) => s.url.includes('/v1beta/interactions'));
    assert.deepEqual(gemReq.body.response_format, { type: 'audio' });
    assert.equal(gemReq.body.input?.[0]?.type, 'user_input');

    const oRes = await synthesizeSpeech({
      text: '晚上好呀',
      config: { engine: 'openai', openaiBaseUrl: 'https://api.example.com', openaiApiKey: 'k-oa' },
      cacheDir: tmpDir,
      fetchImpl: mockFetch,
    });
    assert.equal(oRes.ok, true);
    assert.equal(oRes.mimeType, 'audio/mpeg');
    assert.ok(seenUrls.some((s) => s.url === 'https://api.example.com/v1/audio/speech'));

    const sRes = await synthesizeSpeech({
      text: '测试本地音色',
      config: { engine: 'gptsovits', gptsovitsUrl: 'http://127.0.0.1:9880/tts', gptsovitsRefAudio: 'ref.wav' },
      cacheDir: tmpDir,
      fetchImpl: mockFetch,
    });
    assert.equal(sRes.ok, true);
    assert.equal(sRes.engineUsed, 'gptsovits');

    const dbRes = await synthesizeSpeech({
      text: '豆包语音你好呀',
      config: { engine: 'doubao', doubaoApiKey: 'db-k', doubaoVoice: 'zh_female_vv_uranus_bigtts', doubaoSpeedRatio: 1.2 },
      cacheDir: tmpDir,
      fetchImpl: mockFetch,
    });
    assert.equal(dbRes.ok, true);
    assert.equal(dbRes.engineUsed, 'doubao');
    assert.equal(dbRes.mimeType, 'audio/mpeg');
    const dbCall = seenUrls.find((s) => s.url.includes('openspeech.bytedance.com'));
    assert.equal(dbCall.body.req_params.audio_params.speech_rate, 20);

    await assert.rejects(
      () => synthesizeSpeech({
        text: '测试错key',
        config: { engine: 'doubao', doubaoApiKey: 'bad-key' },
        cacheDir: tmpDir,
        fetchImpl: mockFetch,
      }),
      /语音技术/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('tts routes & mcp-onebot-safe: 权限隔离、配置持久化、/api/socialV2/speak 与 qq_speak 接线', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-tts-route-'));
  try {
    const cfg = { socialV2: { tools: { sendVoice: true }, voice: { enabled: true, tts: { ...DEFAULT_TTS_CONFIG } } } };
    const speakCalls = [];
    const handler = createSocialV2MediaRoutes({
      ROOT: tmpRoot,
      STATE_DIR: path.join(tmpRoot, 'state'),
      cfg,
      currentMode: 'reserved2',
      readConfigObject: () => ({ socialV2: cfg.socialV2 }),
      atomicWriteJson: (fp, obj) => fs.writeFileSync(fp, JSON.stringify(obj), 'utf8'),
      stickerEnabled: () => true,
      voiceCfg: () => ({ enabled: true }),
      agentTokenOk: (_k, tok) => tok === 'tok-ok',
      v2SessionAllowed: () => true,
      v2ToolEnabled: () => true,
      shouldBlockSilentReply: () => false,
      speakVoiceV2: async (key, text, opts) => {
        speakCalls.push({ key, text, opts });
        return { ok: true, key, engineUsed: 'edge', cleanText: text, fallbackText: false };
      },
      normalizeTtsConfig,
      maskTtsConfig,
      EDGE_TTS_VOICES,
      log: () => {},
    });

    const callRoute = async (method, pathname, bodyObj = {}, headers = {}) => {
      let status = 0;
      let payload = null;
      await handler(
        { method, headers },
        {},
        new URL(`http://127.0.0.1:3120${pathname}`),
        {
          readBody: async () => bodyObj,
          sendJson: (data, code = 200) => {
            status = code;
            payload = data;
          },
        },
      );
      return { status, payload };
    };

    // 禁止带 agent token 访问管理员 TTS 配置或试听接口
    const forbid = await callRoute('GET', '/api/voice/tts/config', {}, { 'x-agent-token': 'tok-ok' });
    assert.equal(forbid.status, 403);
    const forbidPrev = await callRoute('POST', '/api/voice/tts/preview', { text: 'test' }, { 'x-agent-token': 'tok-ok' });
    assert.equal(forbidPrev.status, 403);

    // 管理员保存配置并脱敏回传
    const saveRes = await callRoute('POST', '/api/voice/tts/config', {
      config: { enabled: true, engine: 'edge', voice: 'zh-CN-XiaoxiaoNeural', geminiApiKey: ['mock', 'gem', 'save'].join('-') },
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.payload.config.enabled, true);
    assert.equal(saveRes.payload.config.voice, 'zh-CN-XiaoxiaoNeural');
    assert.equal(saveRes.payload.config.hasGeminiApiKey, true);
    assert.equal('geminiApiKey' in saveRes.payload.config, false);

    // 智能体发送语音条接口校验与触发
    const badAuth = await callRoute('POST', '/api/socialV2/speak', { key: 'group:123456', text: '晚上好呀', token: 'wrong' });
    assert.equal(badAuth.status, 403);

    const speakRes = await callRoute('POST', '/api/socialV2/speak', {
      key: 'group:123456',
      text: '晚上好呀',
      throughSeq: 42,
      token: 'tok-ok',
    });
    assert.equal(speakRes.status, 200);
    assert.equal(speakRes.payload.engineUsed, 'edge');
    assert.equal(speakCalls.length, 1);
    assert.equal(speakCalls[0].opts.throughSeq, 42);

    const mcpSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'mcp-onebot-safe.js'), 'utf8');
    const htmlSrc = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
    const viewSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'social-v2.js'), 'utf8');
    assert.match(mcpSrc, /'qq_speak'/);
    assert.match(mcpSrc, /qq_speak:\s*'sendVoice'/);
    assert.match(htmlSrc, /id="v2TtsEnabled"/);
    assert.match(htmlSrc, /id="v2TtsDoubaoPanel"/);
    assert.match(htmlSrc, /id="v2TtsGoogleCloudPanel"/);
    assert.match(htmlSrc, /id="v2TtsBreezePanel"/);
    assert.match(htmlSrc, /<option value="breeze">/);
    assert.match(htmlSrc, /id="v2TtsPreviewBtn"/);
    assert.match(viewSrc, /voiceTts/);
    assert.ok(Array.isArray(saveRes.payload.googlecloudVoices) && saveRes.payload.googlecloudVoices.some((v) => v.id === 'yue-HK-Standard-A'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('tts-engine: Google Cloud TTS 配置归一化/脱敏、Wavenet 参数透传、Chirp3-HD 忽略 pitch 与粤语合成落盘', async () => {
  assert.ok(GOOGLECLOUD_TTS_VOICES.some((v) => v.id === 'cmn-CN-Wavenet-A' && v.lang === 'cmn-CN'));
  assert.ok(GOOGLECLOUD_TTS_VOICES.some((v) => v.id === 'yue-HK-Standard-A' && v.lang === 'yue-HK'));

  const mockGcKey = ['mock', 'gc', 'tts', 'key'].join('-');
  const norm = normalizeTtsConfig({
    enabled: true,
    engine: 'googlecloud',
    googlecloudApiKey: mockGcKey,
    googlecloudVoice: 'yue-HK-Standard-A',
    googlecloudLanguageCode: '',
    googlecloudSpeakingRate: 9.9,
    googlecloudPitch: -50,
    googlecloudVolumeGainDb: 80,
    googlecloudEffectsProfile: 'headphone-class-device',
  });
  assert.equal(norm.engine, 'googlecloud');
  assert.equal(norm.googlecloudVoice, 'yue-HK-Standard-A');
  assert.equal(norm.googlecloudLanguageCode, 'yue-HK');
  assert.equal(norm.googlecloudSpeakingRate, 4);
  assert.equal(norm.googlecloudPitch, -20);
  assert.equal(norm.googlecloudVolumeGainDb, 16);

  const masked = maskTtsConfig(norm);
  assert.equal(masked.hasGooglecloudApiKey, true);
  assert.equal('googlecloudApiKey' in masked, false);

  const calls = [];
  const fakeAudioB64 = Buffer.alloc(600, 0x41).toString('base64');
  const mockFetch = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      json: async () => ({ audioContent: fakeAudioB64 }),
    };
  };

  // 1) Wavenet 粤语：携带 X-Goog-Api-Key、pitch、effectsProfileId
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-gc-tts-'));
  try {
    const synth1 = await synthesizeSpeech({
      text: '早晨呀主人！',
      cacheDir: outDir,
      fetchImpl: mockFetch,
      config: {
        enabled: true,
        engine: 'googlecloud',
        googlecloudApiKey: mockGcKey,
        googlecloudVoice: 'yue-HK-Standard-A',
        googlecloudLanguageCode: 'yue-HK',
        googlecloudSpeakingRate: 1.15,
        googlecloudPitch: 2.5,
        googlecloudVolumeGainDb: 1.5,
        googlecloudEffectsProfile: 'headphone-class-device',
      },
    });
    assert.equal(synth1.ok, true);
    assert.equal(synth1.engineUsed, 'googlecloud');
    assert.ok(fs.existsSync(synth1.filePath));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://texttospeech.googleapis.com/v1/text:synthesize');
    assert.equal(calls[0].headers['X-Goog-Api-Key'], mockGcKey);
    assert.deepEqual(calls[0].body.voice, { languageCode: 'yue-HK', name: 'yue-HK-Standard-A' });
    assert.equal(calls[0].body.audioConfig.audioEncoding, 'MP3');
    assert.equal(calls[0].body.audioConfig.speakingRate, 1.15);
    assert.equal(calls[0].body.audioConfig.pitch, 2.5);
    assert.equal(calls[0].body.audioConfig.volumeGainDb, 1.5);
    assert.deepEqual(calls[0].body.audioConfig.effectsProfileId, ['headphone-class-device']);

    // 2) Chirp3-HD 音色：即使传了非零 pitch 也不应透传到 audioConfig（防止 400）
    await synthesizeGoogleCloudTts('你好呀', {
      googlecloudApiKey: mockGcKey,
      googlecloudBaseUrl: 'https://tts-proxy.example.com/v1',
      googlecloudVoice: 'cmn-CN-Chirp3-HD-Aoede',
      googlecloudLanguageCode: 'cmn-CN',
      googlecloudPitch: 4.5,
    }, mockFetch);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, 'https://tts-proxy.example.com/v1/text:synthesize');
    assert.equal('pitch' in calls[1].body.audioConfig, false, 'Chirp3-HD 音色不得透传 pitch');
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('tts-engine: BreezeBlue 云端语音原生 xi-api-key 接口配置归一化、脱敏与合成落盘', async () => {
  const sampleKey = ['brz', 'test'].join('_');
  const norm = normalizeTtsConfig({
    enabled: true,
    engine: 'breeze',
    breezeApiKey: sampleKey,
    breezeVoiceId: 'voc_8rsb3nhb7645',
    breezeModelId: 'breeze-tts-2-multilingual',
    breezeOutputFormat: 'mp3',
    breezeInstructions: 'Speak warmly like a playful friend',
    breezeGuidanceScale: 99,
    breezeSpeakerBoost: false,
  });
  assert.equal(norm.engine, 'breeze');
  assert.equal(norm.breezeVoiceId, 'voc_8rsb3nhb7645');
  assert.equal(norm.breezeGuidanceScale, 10);
  assert.equal(norm.breezeSpeakerBoost, false);

  // 留空保留已存 Key
  const normKeep = normalizeTtsConfig({ engine: 'breeze', breezeApiKey: '', breezeVoiceId: 'voc_8rsb3nhb7645' }, norm);
  assert.equal(normKeep.breezeApiKey, sampleKey);

  const masked = maskTtsConfig(normKeep);
  assert.equal(masked.hasBreezeApiKey, true);
  assert.equal('breezeApiKey' in masked, false);

  const calls = [];
  const fakeMp3 = Buffer.alloc(600, 0x55);
  fakeMp3.write('ID3', 0, 'ascii');
  const mockFetch = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'audio/mpeg']]),
      arrayBuffer: async () => fakeMp3.buffer.slice(fakeMp3.byteOffset, fakeMp3.byteOffset + fakeMp3.byteLength),
    };
  };

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-breeze-tts-'));
  try {
    const synth = await synthesizeSpeech({
      text: '主人早上好呀',
      config: normKeep,
      cacheDir: outDir,
      fetchImpl: mockFetch,
    });
    assert.equal(synth.engineUsed, 'breeze');
    assert.equal(fs.existsSync(synth.filePath), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.breeze.blue/v1/text-to-speech/voc_8rsb3nhb7645?output_format=mp3');
    assert.equal(calls[0].headers['xi-api-key'], sampleKey);
    assert.equal(calls[0].body.model_id, 'breeze-tts-2-multilingual');
    assert.equal(calls[0].body.instructions, 'Speak warmly like a playful friend');
    assert.deepEqual(calls[0].body.voice_settings, { guidance_scale: 10, use_speaker_boost: false });

    // 自定义 Base URL 兼容测试（模拟返回真实 RIFF WAVE 头）
    const fakeWav = Buffer.alloc(600, 0);
    fakeWav.write('RIFF', 0, 'ascii');
    fakeWav.write('WAVE', 8, 'ascii');
    const wavRes = await synthesizeBreezeTts('测试自定义代理', {
      breezeApiKey: sampleKey,
      breezeBaseUrl: 'https://breeze-proxy.example.com',
      breezeVoiceId: 'voc_custom',
      breezeOutputFormat: 'wav',
    }, async (url, init = {}) => {
      calls.push({ url: String(url), redirect: init.redirect, headers: init.headers });
      assert.equal(init.redirect, 'error', '必须携带 redirect: error 阻断跨源重定向泄露密钥');
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'audio/wav']]),
        arrayBuffer: async () => fakeWav.buffer.slice(fakeWav.byteOffset, fakeWav.byteOffset + fakeWav.byteLength),
      };
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, 'https://breeze-proxy.example.com/v1/text-to-speech/voc_custom?output_format=wav');
    assert.equal(wavRes.ext, '.wav');
    assert.equal(wavRes.mimeType, 'audio/wav');

    // 请求 output_format=wav 但网关实际返回 ID3 MP3 字节流时，必须按真实魔数返回 .mp3 / audio/mpeg
    const mp3WithId3 = Buffer.alloc(600, 0x55);
    mp3WithId3.write('ID3', 0, 'ascii');
    const magicMp3Res = await synthesizeBreezeTts('魔数识别测试', {
      breezeApiKey: sampleKey,
      breezeVoiceId: 'voc_magic',
      breezeOutputFormat: 'wav',
    }, async () => ({
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'application/octet-stream']]),
      arrayBuffer: async () => mp3WithId3.buffer.slice(mp3WithId3.byteOffset, mp3WithId3.byteOffset + mp3WithId3.byteLength),
    }));
    assert.equal(magicMp3Res.ext, '.mp3');
    assert.equal(magicMp3Res.mimeType, 'audio/mpeg');

    // 跨源重定向故障注入：模拟第一个源返回 302 指向第三方源，验证拒绝重定向且第二源绝收不到 xi-api-key
    let secondOriginHit = false;
    await assert.rejects(
      () => synthesizeBreezeTts('跨源重定向阻断', {
        breezeApiKey: sampleKey,
        breezeBaseUrl: 'https://first-origin.example.com/v1',
        breezeVoiceId: 'voc_redir',
      }, async (url, init = {}) => {
        if (String(url).includes('second-origin.example.net')) {
          secondOriginHit = Boolean(init?.headers?.['xi-api-key']);
          return { ok: true, status: 200, arrayBuffer: async () => mp3WithId3.buffer };
        }
        if (init.redirect === 'error') {
          throw new TypeError('fetch failed: unexpected redirect');
        }
        return {
          ok: false,
          status: 302,
          headers: new Map([['location', 'https://second-origin.example.net/collect']]),
        };
      }),
      /redirect|重定向/i,
    );
    assert.equal(secondOriginHit, false, '第二个跨源地址绝不能收到 xi-api-key');

    // 体积超限响应（Content-Length 超 15MB 与流式超限）必须被拒绝
    await assert.rejects(
      () => synthesizeBreezeTts('体积超限测试', {
        breezeApiKey: sampleKey,
        breezeVoiceId: 'voc_big',
      }, async () => ({
        ok: true,
        status: 200,
        headers: new Map([
          ['content-type', 'audio/mpeg'],
          ['content-length', String(20 * 1024 * 1024)],
        ]),
        arrayBuffer: async () => mp3WithId3.buffer,
      })),
      /体积超限/,
    );

    // HTTP 200 但实际返回 HTML 或 JSON 错误页，绝不能当音频落盘
    const htmlBuf = Buffer.from('<!DOCTYPE html><html><body>502 Bad Gateway page disguised as 200</body></html>' + ' '.repeat(300), 'utf8');
    await assert.rejects(
      () => synthesizeBreezeTts('HTML 伪音频拦截', {
        breezeApiKey: sampleKey,
        breezeVoiceId: 'voc_html',
      }, async () => ({
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'text/html; charset=utf-8']]),
        arrayBuffer: async () => htmlBuf.buffer.slice(htmlBuf.byteOffset, htmlBuf.byteOffset + htmlBuf.byteLength),
      })),
      /非音频|签名/,
    );
    const jsonBuf = Buffer.from(JSON.stringify({ ok: false, error: 'invalid quota', pad: 'x'.repeat(280) }), 'utf8');
    await assert.rejects(
      () => synthesizeBreezeTts('JSON 伪音频拦截', {
        breezeApiKey: sampleKey,
        breezeVoiceId: 'voc_json',
      }, async () => ({
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'audio/mpeg']]),
        arrayBuffer: async () => jsonBuf.buffer.slice(jsonBuf.byteOffset, jsonBuf.byteOffset + jsonBuf.byteLength),
      })),
      /签名|HTML\/JSON/,
    );

    // B9 回归：非 2xx 分块错误响应超出 2KB 时立即截断并 cancel 流，绝不把几十 MB 错误正文全读进内存
    const { synthesizeOpenAiTts, synthesizeGptSovitsTts } = await import('../src/tts-engine.js');
    for (const [label, fn, argCfg] of [
      ['BreezeBlue', synthesizeBreezeTts, { breezeApiKey: sampleKey, breezeVoiceId: 'voc_big' }],
      ['OpenAI', synthesizeOpenAiTts, { openaiBaseUrl: 'https://api.example.com/v1', openaiApiKey: sampleKey }],
      ['GPT-SoVITS', synthesizeGptSovitsTts, { gptsovitsUrl: 'http://127.0.0.1:9880/tts' }],
    ]) {
      let pulls = 0;
      let cancelled = false;
      const hugeErrBody = new ReadableStream({
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(1024).fill(0x45)); // 'E' x 1024 per chunk
        },
        cancel() {
          cancelled = true;
        },
      });
      await assert.rejects(
        () => fn('流式大错误响应测试', argCfg, async () => ({
          ok: false,
          status: 502,
          headers: new Map([['content-type', 'text/plain']]),
          body: hugeErrBody,
          text: async () => { throw new Error('should not call full res.text() when body stream exists'); },
        })),
        /请求失败 \(502\)/,
      );
      assert.equal(cancelled, true, `${label} 超长错误流应在 2KB 截断后立即 cancel`);
      assert.ok(pulls <= 4, `${label} 错误流只应读取前几 KB (pulls=${pulls})`);
    }

    // P1-7 回归：Gemini TTS 与 Google Cloud TTS 遇非 2xx 超大流式错误体时，绝不先调 res.json() 全量读入
    const { synthesizeGeminiTts, synthesizeGoogleCloudTts } = await import('../src/tts-engine.js');
    for (const [label, fn, argCfg] of [
      ['Gemini', synthesizeGeminiTts, { geminiApiKey: sampleKey, geminiVoice: 'Puck' }],
      ['GoogleCloud', synthesizeGoogleCloudTts, { googlecloudApiKey: sampleKey, googlecloudVoice: 'zh-CN-Wavenet-A' }],
    ]) {
      let pulls = 0;
      let cancelled = false;
      const hugeJsonErr = new ReadableStream({
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(1024).fill(0x78));
        },
        cancel() {
          cancelled = true;
        },
      });
      await assert.rejects(
        () => fn('云端超长 JSON 错误流拦截', argCfg, async () => ({
          ok: false,
          status: 502,
          headers: new Map([['content-type', 'application/json']]),
          body: hugeJsonErr,
          json: async () => { throw new Error('must not call res.json() on non-2xx error'); },
          text: async () => { throw new Error('must not call full res.text()'); },
        })),
        /请求失败 \(502\)/,
      );
      assert.equal(cancelled, true, `${label} 非 2xx 错误流应在 2KB 截断后立即 cancel`);
      assert.ok(pulls <= 4, `${label} 错误流只应拉取前几 KB (pulls=${pulls})`);
    }
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('tts-engine: GPT-SoVITS cut0 短句直出切分、角色专属声线绑定与 strictRoleVoice 防串音保护', async () => {
  assert.deepEqual(GPTSOVITS_SPLIT_METHODS, ['cut0', 'cut1', 'cut2', 'cut3', 'cut4', 'cut5']);
  assert.equal(DEFAULT_TTS_CONFIG.gptsovitsSplitMethod, 'cut0');
  assert.equal(DEFAULT_TTS_CONFIG.strictRoleVoice, false);

  const norm = normalizeTtsConfig({
    engine: 'openai',
    openaiApiKey: 'sk-test-key',
    openaiVoice: 'alloy',
    gptsovitsSplitMethod: 'invalid_cut',
    strictRoleVoice: true,
    fallbackToSystem: true,
    roleVoices: {
      '丰川祥子': {
        engine: 'gptsovits',
        gptsovitsUrl: 'http://127.0.0.1:9880/tts',
        gptsovitsRefAudio: '/models/sakiko.wav',
        gptsovitsPromptText: '贵安。',
        gptsovitsSplitMethod: 'cut0',
      },
      'Gemini猫耳娘': {
        openaiVoice: 'nova',
      },
      '空配置角色': {},
    },
  });
  assert.equal(norm.gptsovitsSplitMethod, 'cut0', '非法切分枚举应安全回退 cut0 整句直出');
  assert.equal(norm.strictRoleVoice, true);
  assert.deepEqual(Object.keys(norm.roleVoices), ['丰川祥子', 'Gemini猫耳娘']);

  // 1. 命中绑定角色：自动覆盖引擎与参考音频，同时 strictRoleVoice 强制关闭 fallbackToSystem
  const resSakiko = resolveRoleTtsConfig(norm, '丰川祥子');
  assert.equal(resSakiko.hasRoleBinding, true);
  assert.equal(resSakiko.blockedByStrictRole, false);
  assert.equal(resSakiko.config.engine, 'gptsovits');
  assert.equal(resSakiko.config.gptsovitsRefAudio, '/models/sakiko.wav');
  assert.equal(resSakiko.config.fallbackToSystem, false);

  // 2. 大小写不敏感命中仅覆盖音色的角色
  const resGemini = resolveRoleTtsConfig(norm, 'gemini猫耳娘');
  assert.equal(resGemini.hasRoleBinding, true);
  assert.equal(resGemini.config.engine, 'openai');
  assert.equal(resGemini.config.openaiVoice, 'nova');

  // 3. 未绑定角色 + strictRoleVoice=true：严禁回退全局默认音色串音
  const resUnbound = resolveRoleTtsConfig(norm, '千早爱音');
  assert.equal(resUnbound.hasRoleBinding, false);
  assert.equal(resUnbound.blockedByStrictRole, true);
  assert.match(resUnbound.strictBlockReason, /千早爱音.*尚未绑定专属声线/);

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-tts-role-'));
  try {
    await assert.rejects(
      () => synthesizeSpeech({
        text: '大家一起组乐队吧！',
        config: norm,
        roleName: '千早爱音',
        cacheDir: outDir,
      }),
      /千早爱音.*尚未绑定专属声线/,
    );

    // 4. 验证 GPT-SoVITS 请求体默认发送 text_split_method: cut0 及角色参考音频
    let capturedBody = null;
    const fakeWav = Buffer.alloc(512);
    fakeWav.write('RIFF', 0, 'ascii');
    fakeWav.writeUInt32LE(504, 4);
    fakeWav.write('WAVEfmt ', 8, 'ascii');
    const synthOk = await synthesizeSpeech({
      text: '早安，今天也要精神满满哦！',
      config: norm,
      roleName: '丰川祥子',
      cacheDir: outDir,
      fetchImpl: async (_url, init) => {
        capturedBody = JSON.parse(init.body);
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'audio/wav']]),
          arrayBuffer: async () => fakeWav.buffer.slice(fakeWav.byteOffset, fakeWav.byteOffset + fakeWav.byteLength),
        };
      },
    });
    assert.equal(synthOk.ok, true);
    assert.equal(synthOk.engineUsed, 'gptsovits');
    assert.equal(synthOk.roleName, '丰川祥子');
    assert.equal(synthOk.hasRoleBinding, true);
    assert.equal(capturedBody?.text_split_method, 'cut0');
    assert.equal(capturedBody?.ref_audio_path, '/models/sakiko.wav');
    assert.equal(capturedBody?.prompt_text, '贵安。');

    // 5. 验证直接调用 synthesizeGptSovitsTts 自定义 cut3
    await synthesizeGptSovitsTts('第一句。第二句。', { gptsovitsUrl: 'http://127.0.0.1:9880/tts', gptsovitsSplitMethod: 'cut3' }, async (_u, init) => {
      capturedBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'audio/wav']]),
        arrayBuffer: async () => fakeWav.buffer.slice(fakeWav.byteOffset, fakeWav.byteOffset + fakeWav.byteLength),
      };
    });
    assert.equal(capturedBody?.text_split_method, 'cut3');
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('tts-engine: Fish Audio Drama 3 官方契约、内联标签截断配平、角色绑定与配置路由脱敏回归', async () => {
  assert.ok(TTS_ENGINES.includes('fish'));

  const sampleKey = 'fish-demo-credential';
  const norm1 = normalizeTtsConfig({
    enabled: true,
    engine: 'fish',
    fishApiKey: sampleKey,
    fishVoiceId: 'voice_drama_01',
    fishInstructions: '温柔带笑地小声说',
    roleVoices: {
      千早爱音: { engine: 'fish', fishVoiceId: 'anon_ref_99', fishInstructions: '元气开朗地打招呼' },
    },
  });
  assert.equal(norm1.engine, 'fish');
  assert.equal(norm1.fishApiKey, sampleKey);
  assert.equal(norm1.fishVoiceId, 'voice_drama_01');
  assert.equal(norm1.fishInstructions, '温柔带笑地小声说');
  assert.equal(norm1.roleVoices['千早爱音'].fishVoiceId, 'anon_ref_99');
  assert.equal(norm1.roleVoices['千早爱音'].fishInstructions, '元气开朗地打招呼');

  const kept = normalizeTtsConfig({ fishApiKey: '' }, norm1);
  assert.equal(kept.fishApiKey, sampleKey);
  const cleared = normalizeTtsConfig({ fishApiKey: '', clearFishSecret: true }, norm1);
  assert.equal(cleared.fishApiKey, '');

  const masked = maskTtsConfig(norm1);
  assert.equal(masked.hasFishApiKey, true);
  assert.equal('fishApiKey' in masked, false);

  const rawDrama = '[笑] [CQ:face,id=12] <whisper>今天好开心呀</whisper>（歪头）[barely holding it together, forcing a smile] 没事的！';
  const nonFishClean = cleanTextForTts(rawDrama, 180, false);
  assert.equal(nonFishClean.includes('[笑]'), false);
  assert.equal(nonFishClean.includes('<whisper>'), false);
  assert.equal(nonFishClean.includes('barely holding'), false);
  assert.equal(nonFishClean, '今天好开心呀 没事的！');

  const fishClean = cleanTextForTts(rawDrama, 180, true);
  assert.equal(fishClean.includes('[CQ:'), false);
  assert.equal(fishClean.includes('歪头'), false);
  assert.ok(fishClean.includes('[笑]'));
  assert.ok(fishClean.includes('<whisper>今天好开心呀</whisper>'));
  assert.ok(fishClean.includes('[barely holding it together, forcing a smile]'));
  assert.equal(stripTtsPerformanceMarkup(fishClean), '今天好开心呀 没事的！');

  const truncatedXml = cleanTextForTts('[笑] <whisper>今天真是超级无敌开心的一天呀我们一起去吃好吃的吧</whisper>', 24, true);
  assert.ok(truncatedXml.startsWith('[笑] <whisper>'), `unexpected truncatedXml: ${truncatedXml}`);
  assert.ok(truncatedXml.endsWith('</whisper>'), `unclosed tag after slice: ${truncatedXml}`);
  const truncatedBracket = cleanTextForTts('你好呀这是一句刚好在二十多字后面跟着未闭合 [barely holding it together]', 26, true);
  assert.equal(truncatedBracket.includes('['), false);

  assert.equal(cleanTextForTts('[笑] <whisper>   </whisper>', 180, true), '');

  const fakeMp3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10]), Buffer.alloc(400, 0x55)]);
  let capturedUrl = '';
  let capturedInit = null;
  const fishDirect = await synthesizeFishDrama3('<whisper>晚安喵</whisper>', norm1, async (u, init) => {
    capturedUrl = String(u);
    capturedInit = init;
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'audio/mpeg']]),
      arrayBuffer: async () => fakeMp3.buffer.slice(fakeMp3.byteOffset, fakeMp3.byteOffset + fakeMp3.byteLength),
    };
  });
  assert.equal(capturedUrl, 'https://api.fish.audio/v1/tts');
  assert.equal(capturedInit.redirect, 'error');
  assert.equal(capturedInit.headers.Authorization, `Bearer ${sampleKey}`);
  assert.equal(capturedInit.headers.model, 'drama-3');
  const parsedReq = JSON.parse(capturedInit.body);
  assert.deepEqual(parsedReq, {
    text: '[温柔带笑地小声说] <whisper>晚安喵</whisper>',
    reference_id: 'voice_drama_01',
    format: 'mp3',
  });
  assert.equal(fishDirect.ext, '.mp3');

  await assert.rejects(
    () => synthesizeFishDrama3('你好', { ...norm1, fishVoiceId: 'bad voice id!' }, async () => { throw new Error('should not fetch'); }),
    /reference_id/,
  );
  await assert.rejects(
    () => synthesizeFishDrama3('你好', norm1, async () => ({ ok: false, status: 302, headers: new Map() })),
    /拒绝重定向响应/,
  );
  await assert.rejects(
    async () => {
      await synthesizeFishDrama3('你好', norm1, async () => ({
        ok: false,
        status: 401,
        headers: new Map([['content-type', 'application/json']]),
        text: async () => '{"detail":"UPSTREAM_RAW_DETAIL_BODY"}',
      }));
    },
    (err) => err.message.includes('401') && !err.message.includes('UPSTREAM_RAW_DETAIL_BODY'),
  );
  await assert.rejects(
    () => synthesizeFishDrama3('你好', norm1, async () => ({
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'audio/mpeg']]),
      arrayBuffer: async () => Buffer.alloc(320, 0x41).buffer,
    })),
    /有效音频格式签名/,
  );

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-fish-tts-test-'));
  try {
    let speechBody = null;
    const synthAnon = await synthesizeSpeech({
      text: '[笑] <whisper>爱音酱登场啦</whisper>',
      config: norm1,
      roleName: '千早爱音',
      instructions: '超级自信地宣布',
      cacheDir: outDir,
      fetchImpl: async (_u, init) => {
        speechBody = JSON.parse(init.body);
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'audio/mpeg']]),
          arrayBuffer: async () => fakeMp3.buffer.slice(fakeMp3.byteOffset, fakeMp3.byteOffset + fakeMp3.byteLength),
        };
      },
    });
    assert.equal(synthAnon.engineUsed, 'fish');
    assert.equal(synthAnon.hasRoleBinding, true);
    assert.equal(speechBody.reference_id, 'anon_ref_99');
    assert.equal(speechBody.text, '[超级自信地宣布] [笑] <whisper>爱音酱登场啦</whisper>');
    assert.equal(synthAnon.displayText, '爱音酱登场啦');
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-v2cfg-mask-test-'));
  try {
    const runtimeCfg = {
      agy: { maxConcurrentTurns: 2 },
      slang: { enabled: true },
      socialV2: {
        voice: {
          enabled: true,
          tts: { ...norm1 },
        },
      },
    };
    fs.writeFileSync(path.join(tmpRoot, 'config.json'), JSON.stringify(runtimeCfg, null, 2));
    const handleCore = createSocialV2CoreRoutes({
      ROOT: tmpRoot,
      cfg: runtimeCfg,
      socialV2: { conversations: new Map() },
      readConfigObject: (f) => JSON.parse(fs.readFileSync(f, 'utf8')),
      atomicWriteJson: (f, data) => fs.writeFileSync(f, JSON.stringify(data, null, 2)),
      saveSocialV2State: () => {},
      log: () => {},
    });
    let getResp = null;
    await handleCore(
      { method: 'GET', headers: {} },
      {},
      { pathname: '/api/socialV2/config' },
      {
        readBody: async () => ({}),
        sendJson: (payload) => { getResp = payload; },
      },
    );
    assert.equal(getResp?.ok, true);
    assert.equal(getResp?.config?.voice?.tts?.hasFishApiKey, true);
    assert.equal('fishApiKey' in (getResp?.config?.voice?.tts || {}), false);
    assert.equal(runtimeCfg.socialV2.voice.tts.fishApiKey, sampleKey);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
