/**
 * 纯 JS 标准 MIDI (SMF Format 1) 编译器与乐谱解析引擎 (midi-engine.mjs)
 *
 * 零第三方依赖：
 * - 从猫猫纯文本回复中提取 [HAKIMI_SCORE]...[/HAKIMI_SCORE] 或 ```hakimi-score ... ``` 乐谱块
 * - 支持音名（如 C4 / F#5 / Bb3）与 MIDI 编号（0-127）、和弦数组、简写元组 [pitch, beat, dur, vel?]
 * - 严格安全边界校验（最大音轨/音符数/总时长/BPM 范围）
 * - 内置 4 套多轨示范编曲预设供 /编曲 指令与本地测试直接使用
 */
import fs from 'node:fs';
import path from 'node:path';

export const MAX_TRACKS = 16;
export const MAX_NOTES_TOTAL = 4000;
export const MAX_DURATION_SECONDS = 300;
export const MIN_TEMPO_BPM = 30;
export const MAX_TEMPO_BPM = 240;
export const TICKS_PER_BEAT = 480;

export const SCORE_PROMPT_RULE_SNIPPET = [
  '【编曲乐谱纯文本输出协议（安全沙箱兼容）】',
  '当主人要求你作曲、编曲或写一首曲子发到聊天里时，请不要寻找外部编曲工具，直接用自然语言回复并在末尾附带一段标准乐谱 JSON，用 [HAKIMI_SCORE] 和 [/HAKIMI_SCORE] 包裹：',
  '[HAKIMI_SCORE]',
  '{',
  '  "title": "moonlit_cats",',
  '  "tempo": 92,',
  '  "timeSignature": [4, 4],',
  '  "tracks": [',
  '    { "instrument": "acoustic_grand_piano", "volume": 96, "notes": [["E4", 0, 1, 88], ["G4", 1, 1, 84], ["B4", 2, 2, 92]] },',
  '    { "instrument": "string_ensemble_1", "volume": 68, "notes": [[["C3","G3","E4"], 0, 4, 65]] }',
  '  ]',
  '}',
  '[/HAKIMI_SCORE]',
  '说明：instrument 支持常见英文/中文乐器名或 GM 编号 0-127（鼓组写 "drums"）；notes 每项为 [音名或数组, 起始拍, 时值拍, 力度0-127] 或 {pitch, beat, duration, velocity}；总时长不超过 180 秒。后台会自动把乐谱渲染成音频并发送到群里。',
].join('\n');

const NOTE_OFFSETS = Object.freeze({
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
});

const GM_INSTRUMENT_ALIASES = Object.freeze({
  piano: 0,
  acoustic_grand_piano: 0,
  grand_piano: 0,
  钢琴: 0,
  bright_piano: 1,
  electric_piano: 4,
  electric_piano_1: 4,
  rhodes: 4,
  电钢: 4,
  harpsichord: 6,
  celesta: 8,
  glockenspiel: 9,
  music_box: 10,
  八音盒: 10,
  vibraphone: 11,
  marimba: 12,
  xylophone: 13,
  kalimba: 108,
  卡林巴: 108,
  accordion: 21,
  nylon_guitar: 24,
  acoustic_guitar: 24,
  acoustic_guitar_nylon: 24,
  steel_guitar: 25,
  吉他: 24,
  木吉他: 25,
  electric_guitar: 27,
  jazz_guitar: 26,
  clean_guitar: 27,
  muted_guitar: 28,
  overdriven_guitar: 29,
  distortion_guitar: 30,
  acoustic_bass: 32,
  electric_bass: 33,
  finger_bass: 33,
  bass: 33,
  贝斯: 33,
  synth_bass: 38,
  violin: 40,
  小提琴: 40,
  viola: 41,
  cello: 42,
  大提琴: 42,
  contrabass: 43,
  pizzicato_strings: 45,
  harp: 46,
  orchestral_harp: 46,
  竖琴: 46,
  timpani: 47,
  strings: 48,
  string_ensemble_1: 48,
  string_ensemble_2: 49,
  弦乐: 48,
  synth_strings: 50,
  choir: 52,
  trumpet: 56,
  小号: 56,
  trombone: 57,
  french_horn: 60,
  brass: 61,
  alto_sax: 65,
  tenor_sax: 66,
  sax: 65,
  萨克斯: 65,
  oboe: 68,
  clarinet: 71,
  piccolo: 72,
  flute: 73,
  长笛: 73,
  recorder: 74,
  pan_flute: 75,
  shakuhachi: 77,
  ocarina: 79,
  square_lead: 80,
  saw_lead: 81,
  lead: 80,
  warm_pad: 89,
  pad: 89,
  合成铺底: 89,
  koto: 107,
  古筝: 107,
});

export function noteToMidi(input) {
  if (typeof input === 'number' && Number.isFinite(input)) {
    const n = Math.round(input);
    return n >= 0 && n <= 127 ? n : null;
  }
  const s = String(input ?? '').trim();
  if (!s) return null;
  if (/^\d{1,3}$/.test(s)) {
    const n = Number(s);
    return n >= 0 && n <= 127 ? n : null;
  }
  const m = /^([A-Ga-g])([#b♯♭]?)(-?\d)$/.exec(s);
  if (!m) return null;
  const letter = m[1].toUpperCase();
  const accidental = m[2];
  const octave = Number(m[3]);
  let semi = NOTE_OFFSETS[letter];
  if (accidental === '#' || accidental === '♯') semi += 1;
  else if (accidental === 'b' || accidental === '♭') semi -= 1;
  const midi = (octave + 1) * 12 + semi;
  return midi >= 0 && midi <= 127 ? midi : null;
}

export function resolveInstrumentProgram(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return { program: Math.max(0, Math.min(127, Math.round(raw))), isDrums: false };
  }
  const clean = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!clean) return { program: 0, isDrums: false };
  if (clean === 'drums' || clean === 'drum' || clean === 'percussion' || clean === '鼓' || clean === '鼓组') {
    return { program: 0, isDrums: true };
  }
  if (/^\d{1,3}$/.test(clean)) {
    const n = Number(clean);
    return { program: Math.max(0, Math.min(127, n)), isDrums: false };
  }
  if (Object.hasOwn(GM_INSTRUMENT_ALIASES, clean)) {
    return { program: GM_INSTRUMENT_ALIASES[clean], isDrums: false };
  }
  for (const [alias, prog] of Object.entries(GM_INSTRUMENT_ALIASES)) {
    if (clean.includes(alias)) return { program: prog, isDrums: false };
  }
  return { program: 0, isDrums: false };
}

export function sanitizeTrackSlug(rawTitle, fallback = 'hakimi_track') {
  const cleaned = String(rawTitle || '')
    .trim()
    .replace(/[^\p{L}\p{N}_-]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

export function extractScoreBlock(rawText) {
  const text = String(rawText || '');
  if (!text) return null;

  const tagMatch = /\[HAKIMI_SCORE\]([\s\S]*?)\[\/HAKIMI_SCORE\]/i.exec(text);
  if (tagMatch && tagMatch[1]) {
    return tagMatch[1].trim();
  }
  const fenceMatch = /```(?:hakimi-score|score-json)\s*([\s\S]*?)```/i.exec(text);
  if (fenceMatch && fenceMatch[1]) {
    return fenceMatch[1].trim();
  }
  return null;
}

function normalizeNoteItem(item) {
  if (Array.isArray(item)) {
    const [pitchRaw, beatRaw, durRaw = 1, velRaw = 88] = item;
    return { pitchRaw, beat: Number(beatRaw), duration: Number(durRaw), velocity: Number(velRaw) };
  }
  if (item && typeof item === 'object') {
    const pitchRaw = item.pitches ?? item.notes ?? item.pitch ?? item.note;
    const beat = Number(item.beat ?? item.start ?? item.time ?? 0);
    const duration = Number(item.duration ?? item.dur ?? item.len ?? 1);
    const velocity = Number(item.velocity ?? item.vel ?? 88);
    return { pitchRaw, beat, duration, velocity };
  }
  return null;
}

export function parseScorePayload(rawJsonText) {
  const cleaned = String(rawJsonText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```$/i, '')
    .trim();
  if (!cleaned) throw new Error('乐谱内容为空');
  if (cleaned.length > 200_000) throw new Error('乐谱 JSON 体积过大');

  const parsed = JSON.parse(cleaned);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('乐谱顶层必须是 JSON 对象');
  }

  const rawTempo = Number(parsed.tempo ?? parsed.bpm ?? 92);
  const tempo = Number.isFinite(rawTempo)
    ? Math.max(MIN_TEMPO_BPM, Math.min(MAX_TEMPO_BPM, rawTempo))
    : 92;

  const tsRaw = Array.isArray(parsed.timeSignature) ? parsed.timeSignature : [4, 4];
  const num = Math.max(1, Math.min(16, Math.round(Number(tsRaw[0]) || 4)));
  const denCandidate = Math.round(Number(tsRaw[1]) || 4);
  const den = [1, 2, 4, 8, 16].includes(denCandidate) ? denCandidate : 4;

  const rawTracks = Array.isArray(parsed.tracks) ? parsed.tracks : [];
  if (rawTracks.length === 0) throw new Error('乐谱缺少 tracks 音轨数组');
  if (rawTracks.length > MAX_TRACKS) throw new Error(`音轨数量超过上限 (${MAX_TRACKS})`);

  const tracks = [];
  let totalNotes = 0;
  let maxBeatEnd = 0;

  for (let i = 0; i < rawTracks.length; i += 1) {
    const t = rawTracks[i];
    if (!t || typeof t !== 'object') continue;
    const isDrumsFlag = Boolean(t.isDrums || t.drums);
    const resolved = isDrumsFlag
      ? { program: 0, isDrums: true }
      : resolveInstrumentProgram(t.instrument ?? t.program ?? 0);
    const volume = Math.max(0, Math.min(127, Math.round(Number(t.volume ?? 96) || 96)));
    const rawNotes = Array.isArray(t.notes) ? t.notes : [];
    const notes = [];

    for (const rawNote of rawNotes) {
      const norm = normalizeNoteItem(rawNote);
      if (!norm) continue;
      if (!Number.isFinite(norm.beat) || norm.beat < 0) continue;
      const dur = Number.isFinite(norm.duration) && norm.duration > 0
        ? Math.min(64, norm.duration)
        : 0.5;
      const vel = Number.isFinite(norm.velocity)
        ? Math.max(1, Math.min(127, Math.round(norm.velocity)))
        : 88;
      const pitchList = Array.isArray(norm.pitchRaw) ? norm.pitchRaw : [norm.pitchRaw];

      for (const p of pitchList) {
        const midi = noteToMidi(p);
        if (midi === null) continue;
        totalNotes += 1;
        if (totalNotes > MAX_NOTES_TOTAL) {
          throw new Error(`乐谱音符总数超过上限 (${MAX_NOTES_TOTAL})`);
        }
        const endBeat = norm.beat + dur;
        if (endBeat > maxBeatEnd) maxBeatEnd = endBeat;
        notes.push({ midi, beat: norm.beat, duration: dur, velocity: vel });
      }
    }

    if (notes.length > 0) {
      tracks.push({
        name: String(t.name || `Track ${i + 1}`).slice(0, 48),
        program: resolved.program,
        isDrums: resolved.isDrums,
        volume,
        notes,
      });
    }
  }

  if (tracks.length === 0) throw new Error('乐谱中没有有效的可演奏音符');
  const estimatedSeconds = (maxBeatEnd * 60) / tempo;
  if (estimatedSeconds > MAX_DURATION_SECONDS) {
    throw new Error(`乐曲预计时长 ${estimatedSeconds.toFixed(1)}s 超过上限 (${MAX_DURATION_SECONDS}s)`);
  }

  return {
    title: sanitizeTrackSlug(parsed.title || parsed.name, 'hakimi_compose'),
    tempo,
    timeSignature: [num, den],
    tracks,
    noteCount: totalNotes,
    estimatedSeconds: Math.round(estimatedSeconds * 10) / 10,
  };
}

function encodeVlq(value) {
  let v = Math.max(0, Math.floor(value));
  const bytes = [v & 0x7f];
  v >>= 7;
  while (v > 0) {
    bytes.unshift((v & 0x7f) | 0x80);
    v >>= 7;
  }
  return Buffer.from(bytes);
}

function makeChunk(tag, dataBuf) {
  const hdr = Buffer.alloc(8);
  hdr.write(tag, 0, 4, 'ascii');
  hdr.writeUInt32BE(dataBuf.length, 4);
  return Buffer.concat([hdr, dataBuf]);
}

function buildTrackChunk(events) {
  events.sort((a, b) => a.tick - b.tick || a.order - b.order);
  const parts = [];
  let prevTick = 0;
  for (const ev of events) {
    const delta = Math.max(0, ev.tick - prevTick);
    prevTick = ev.tick;
    parts.push(encodeVlq(delta), ev.bytes);
  }
  parts.push(encodeVlq(0), Buffer.from([0xff, 0x2f, 0x00]));
  return makeChunk('MTrk', Buffer.concat(parts));
}

export function encodeSmfFormat1(score) {
  const trackCount = 1 + score.tracks.length;
  const header = Buffer.alloc(6);
  header.writeUInt16BE(1, 0); // Format 1
  header.writeUInt16BE(trackCount, 2);
  header.writeUInt16BE(TICKS_PER_BEAT, 4);
  const chunks = [makeChunk('MThd', header)];

  const usPerBeat = Math.max(250_000, Math.min(2_000_000, Math.round(60_000_000 / score.tempo)));
  const [num, den] = score.timeSignature;
  const denPow = Math.max(0, Math.min(4, Math.round(Math.log2(den))));
  const tempoBytes = Buffer.from([
    0xff, 0x51, 0x03,
    (usPerBeat >> 16) & 0xff,
    (usPerBeat >> 8) & 0xff,
    usPerBeat & 0xff,
  ]);
  const tsBytes = Buffer.from([0xff, 0x58, 0x04, num, denPow, 24, 8]);
  const titleBytes = Buffer.concat([
    Buffer.from([0xff, 0x03]),
    encodeVlq(Buffer.byteLength(score.title, 'utf8')),
    Buffer.from(score.title, 'utf8'),
  ]);
  chunks.push(buildTrackChunk([
    { tick: 0, order: 0, bytes: titleBytes },
    { tick: 0, order: 1, bytes: tsBytes },
    { tick: 0, order: 2, bytes: tempoBytes },
  ]));

  let melodicChannel = 0;
  for (const trk of score.tracks) {
    let ch = 9;
    if (!trk.isDrums) {
      if (melodicChannel === 9) melodicChannel += 1;
      ch = melodicChannel % 16;
      if (ch === 9) ch = 0;
      melodicChannel += 1;
    }
    const events = [];
    const nameBuf = Buffer.from(trk.name, 'utf8');
    events.push({
      tick: 0,
      order: 0,
      bytes: Buffer.concat([Buffer.from([0xff, 0x03]), encodeVlq(nameBuf.length), nameBuf]),
    });
    if (!trk.isDrums) {
      events.push({ tick: 0, order: 1, bytes: Buffer.from([0xc0 | ch, trk.program & 0x7f]) });
    }
    events.push({ tick: 0, order: 2, bytes: Buffer.from([0xb0 | ch, 7, trk.volume & 0x7f]) });

    for (const n of trk.notes) {
      const startTick = Math.max(0, Math.round(n.beat * TICKS_PER_BEAT));
      const endTick = Math.max(startTick + 24, Math.round((n.beat + n.duration) * TICKS_PER_BEAT));
      events.push({ tick: startTick, order: 4, bytes: Buffer.from([0x90 | ch, n.midi & 0x7f, n.velocity & 0x7f]) });
      events.push({ tick: endTick, order: 3, bytes: Buffer.from([0x80 | ch, n.midi & 0x7f, 0]) });
    }
    chunks.push(buildTrackChunk(events));
  }

  return Buffer.concat(chunks);
}

export function compileScoreToMidiFile(score, outMidiPath) {
  const buf = encodeSmfFormat1(score);
  fs.mkdirSync(path.dirname(outMidiPath), { recursive: true });
  fs.writeFileSync(outMidiPath, buf);
  return {
    midiPath: outMidiPath,
    sizeBytes: buf.length,
    title: score.title,
    tempo: score.tempo,
    noteCount: score.noteCount,
    estimatedSeconds: score.estimatedSeconds,
  };
}

export function getBuiltInPresetScore(rawQuery = '') {
  const q = String(rawQuery || '').trim().toLowerCase();

  if (/八音盒|星空|music[_ ]?box|box|童话|摇篮/i.test(q)) {
    return parseScorePayload(JSON.stringify({
      title: 'starlight_music_box',
      tempo: 108,
      timeSignature: [3, 4],
      tracks: [
        {
          name: 'Music Box',
          instrument: 'music_box',
          volume: 104,
          notes: [
            ['E5', 0, 1, 90], ['G5', 1, 1, 86], ['C6', 2, 1, 94],
            ['B5', 3, 1.5, 90], ['A5', 4.5, 0.5, 82], ['G5', 5, 1, 86],
            ['F5', 6, 1, 88], ['A5', 7, 1, 85], ['G5', 8, 1, 90],
            ['E5', 9, 2.5, 88],
            ['D5', 12, 1, 86], ['F5', 13, 1, 84], ['A5', 14, 1, 90],
            ['G5', 15, 1.5, 88], ['F5', 16.5, 0.5, 80], ['E5', 17, 1, 84],
            ['D5', 18, 1, 86], ['B4', 19, 1, 82], ['D5', 20, 1, 86],
            ['C5', 21, 3, 92],
          ],
        },
        {
          name: 'Harp Arpeggio',
          instrument: 'harp',
          volume: 74,
          notes: [
            ['C4', 0, 1, 68], ['G4', 1, 1, 66], ['E4', 2, 1, 64],
            ['G3', 3, 1, 66], ['D4', 4, 1, 64], ['B4', 5, 1, 64],
            ['F3', 6, 1, 66], ['C4', 7, 1, 64], ['A4', 8, 1, 66],
            ['C4', 9, 1, 66], ['G4', 10, 1, 64], ['E4', 11, 1, 62],
            ['D3', 12, 1, 66], ['A3', 13, 1, 64], ['F4', 14, 1, 66],
            ['G3', 15, 1, 66], ['D4', 16, 1, 64], ['B4', 17, 1, 64],
            ['G3', 18, 1, 64], ['D4', 19, 1, 62], ['F4', 20, 1, 64],
            [['C3', 'G3', 'E4'], 21, 3, 72],
          ],
        },
      ],
    }));
  }

  if (/lofi|lo-fi|午后|猫|爵士|jazz|chill/i.test(q)) {
    return parseScorePayload(JSON.stringify({
      title: 'catnap_lofi_afternoon',
      tempo: 84,
      timeSignature: [4, 4],
      tracks: [
        {
          name: 'Rhodes Chords',
          instrument: 'electric_piano_1',
          volume: 92,
          notes: [
            [['F3', 'A3', 'C4', 'E4'], 0, 3.5, 76],
            [['E3', 'G3', 'B3', 'D4'], 4, 3.5, 74],
            [['D3', 'F3', 'A3', 'C4'], 8, 3.5, 76],
            [['C3', 'E3', 'G3', 'B3'], 12, 3.5, 78],
            [['F3', 'A3', 'C4', 'E4'], 16, 3.5, 76],
            [['G3', 'B3', 'D4', 'F4'], 20, 3.5, 76],
            [['C3', 'E3', 'G3', 'B3'], 24, 4, 80],
          ],
        },
        {
          name: 'Soft Melody',
          instrument: 'flute',
          volume: 86,
          notes: [
            ['A4', 0.5, 1, 78], ['C5', 1.5, 1, 82], ['E5', 2.5, 1.5, 86],
            ['D5', 4.5, 1.5, 80], ['B4', 6, 1.5, 76],
            ['A4', 8.5, 1, 78], ['C5', 9.5, 1, 82], ['F5', 10.5, 1.5, 86],
            ['E5', 12, 3, 84],
            ['A4', 16.5, 1, 78], ['C5', 17.5, 1, 82], ['G5', 18.5, 1.5, 86],
            ['F5', 20, 1.5, 82], ['D5', 21.5, 1.5, 78],
            ['E5', 24, 4, 86],
          ],
        },
        {
          name: 'Finger Bass',
          instrument: 'finger_bass',
          volume: 94,
          notes: [
            ['F2', 0, 2, 86], ['C3', 2.5, 1.5, 80],
            ['E2', 4, 2, 84], ['B2', 6.5, 1.5, 78],
            ['D2', 8, 2, 86], ['A2', 10.5, 1.5, 80],
            ['C2', 12, 3.5, 88],
            ['F2', 16, 2, 86], ['G2', 20, 2, 86], ['C2', 24, 4, 90],
          ],
        },
        {
          name: 'Chill Drums',
          isDrums: true,
          volume: 82,
          notes: [
            [36, 0, 0.25, 86], [42, 0, 0.25, 62], [42, 1, 0.25, 58], [38, 2, 0.25, 78], [42, 2, 0.25, 62], [36, 2.5, 0.25, 72], [42, 3, 0.25, 58],
            [36, 4, 0.25, 84], [42, 4, 0.25, 62], [42, 5, 0.25, 58], [38, 6, 0.25, 78], [42, 6, 0.25, 62], [42, 7, 0.25, 58],
            [36, 8, 0.25, 86], [42, 8, 0.25, 62], [42, 9, 0.25, 58], [38, 10, 0.25, 78], [42, 10, 0.25, 62], [36, 10.5, 0.25, 72], [42, 11, 0.25, 58],
            [36, 12, 0.25, 84], [42, 12, 0.25, 62], [38, 14, 0.25, 78], [42, 14, 0.25, 62],
            [36, 16, 0.25, 86], [38, 18, 0.25, 78], [36, 20, 0.25, 86], [38, 22, 0.25, 78], [36, 24, 0.5, 88], [49, 24, 1, 74],
          ],
        },
      ],
    }));
  }

  if (/冒险|勇者|燃|adventure|epic|战斗/i.test(q)) {
    return parseScorePayload(JSON.stringify({
      title: 'cat_adventure_march',
      tempo: 124,
      timeSignature: [4, 4],
      tracks: [
        {
          name: 'Heroic Strings',
          instrument: 'strings',
          volume: 96,
          notes: [
            ['C5', 0, 1, 96], ['G4', 1, 0.5, 86], ['C5', 1.5, 0.5, 90], ['D5', 2, 1, 96], ['E5', 3, 1, 100],
            ['F5', 4, 1.5, 102], ['E5', 5.5, 0.5, 92], ['D5', 6, 2, 96],
            ['E5', 8, 1, 98], ['C5', 9, 1, 92], ['D5', 10, 1, 94], ['B4', 11, 1, 90],
            ['C5', 12, 4, 104],
          ],
        },
        {
          name: 'Brass Harmony',
          instrument: 'french_horn',
          volume: 86,
          notes: [
            [['C4', 'G4'], 0, 4, 82],
            [['F3', 'C4'], 4, 2, 84], [['G3', 'D4'], 6, 2, 86],
            [['A3', 'E4'], 8, 2, 84], [['G3', 'D4'], 10, 2, 86],
            [['C4', 'G4'], 12, 4, 92],
          ],
        },
        {
          name: 'Timpani',
          instrument: 'timpani',
          volume: 90,
          notes: [
            ['C3', 0, 1, 92], ['G2', 2, 1, 86],
            ['F2', 4, 1, 90], ['G2', 6, 1, 92],
            ['A2', 8, 1, 88], ['G2', 10, 1, 90],
            ['C3', 12, 2, 98],
          ],
        },
      ],
    }));
  }

  return parseScorePayload(JSON.stringify({
    title: 'rainy_night_piano',
    tempo: 92,
    timeSignature: [4, 4],
    tracks: [
      {
        name: 'Grand Piano Melody',
        instrument: 'acoustic_grand_piano',
        volume: 100,
        notes: [
          ['E4', 0, 1, 84], ['G4', 1, 1, 86], ['B4', 2, 1.5, 92], ['A4', 3.5, 0.5, 82],
          ['G4', 4, 2, 88], ['E4', 6, 2, 84],
          ['F4', 8, 1, 84], ['A4', 9, 1, 88], ['C5', 10, 1.5, 94], ['B4', 11.5, 0.5, 84],
          ['A4', 12, 2, 88], ['G4', 14, 2, 82],
          ['E4', 16, 1, 84], ['G4', 17, 1, 88], ['D5', 18, 1.5, 96], ['C5', 19.5, 0.5, 86],
          ['B4', 20, 2, 90], ['A4', 22, 1, 84], ['G4', 23, 1, 82],
          ['E4', 24, 4, 88],
        ],
      },
      {
        name: 'Left Hand Accompaniment',
        instrument: 'acoustic_grand_piano',
        volume: 78,
        notes: [
          ['C3', 0, 1, 70], ['G3', 1, 1, 68], ['E4', 2, 2, 66],
          ['G2', 4, 1, 70], ['D3', 5, 1, 68], ['B3', 6, 2, 66],
          ['F2', 8, 1, 70], ['C3', 9, 1, 68], ['A3', 10, 2, 68],
          ['C3', 12, 1, 70], ['G3', 13, 1, 68], ['E3', 14, 2, 66],
          ['A2', 16, 1, 70], ['E3', 17, 1, 68], ['C4', 18, 2, 68],
          ['G2', 20, 1, 70], ['D3', 21, 1, 68], ['B3', 22, 2, 66],
          [['C3', 'G3', 'C4'], 24, 4, 74],
        ],
      },
      {
        name: 'Warm Strings Pad',
        instrument: 'string_ensemble_1',
        volume: 64,
        notes: [
          [['C4', 'E4', 'G4'], 0, 4, 60],
          [['G3', 'B3', 'D4'], 4, 4, 58],
          [['F3', 'A3', 'C4'], 8, 4, 60],
          [['C4', 'E4', 'G4'], 12, 4, 58],
          [['A3', 'C4', 'E4'], 16, 4, 60],
          [['G3', 'B3', 'D4'], 20, 4, 58],
          [['C4', 'E4', 'G4'], 24, 4, 62],
        ],
      },
    ],
  }));
}
