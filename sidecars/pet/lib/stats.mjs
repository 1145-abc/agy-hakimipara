// Live numbers for the conversation she is watching: context, speed, time to first token, steps.
// They come from the language server's record of each model call. That record repeats the whole
// system prompt per call, so only new calls are ever fetched, and only a few numbers are kept.
import { fill } from './lines.mjs';
import { formatDuration } from './quota.mjs';

const KEEP = 12;
const RECENT = 8;
// Replies made only of a tool call arrive in one burst, which would read as thousands of tokens a
// second. Only calls that streamed for a while say anything about speed.
const MIN_STREAM_S = 1;

const count = value => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
};
// Durations arrive as protobuf JSON strings such as "7.472507200s".
const seconds = value => {
  const number = Number.parseFloat(String(value ?? ''));
  return Number.isFinite(number) && number >= 0 ? number : null;
};

export function parseCall(entry) {
  const chat = entry?.chatModel;
  if (!chat) return null;
  const usage = chat.usage || {}, window = chat.chatStartMetadata?.contextWindowMetadata || {};
  return {
    model: typeof chat.modelDisplayName === 'string' ? chat.modelDisplayName : '',
    output: count(usage.outputTokens),
    ttft: seconds(chat.timeToFirstToken),
    stream: seconds(chat.streamingDuration),
    contextUsed: count(window.estimatedTokensUsed) || null,
    contextMax: count(window.maxContextTokens) || null,
  };
}

// Pure: what the recent calls add up to. Speed counts thinking too, since it streams in the same
// window; the time to first token is a median because a single slow start is common.
export function summarizeCalls(calls, { recent = RECENT } = {}) {
  if (!calls.length) return null;
  const window = calls.slice(-recent);
  const timed = window.filter(call => call.stream >= MIN_STREAM_S && call.output > 0);
  const streamed = timed.reduce((sum, call) => sum + call.stream, 0);
  const starts = window.map(call => call.ttft).filter(value => value > 0).sort((a, b) => a - b);
  const middle = starts.length >> 1;
  const sized = calls.findLast(call => call.contextMax);
  return {
    model: calls.findLast(call => call.model)?.model || '',
    contextUsed: sized?.contextUsed ?? null,
    contextMax: sized?.contextMax ?? null,
    speed: streamed ? timed.reduce((sum, call) => sum + call.output, 0) / streamed : null,
    ttft: starts.length ? (starts.length % 2 ? starts[middle] : (starts[middle - 1] + starts[middle]) / 2) : null,
  };
}

export class SessionStats {
  constructor({ ls, keep = KEEP, minIntervalMs = 3000, now = Date.now }) {
    Object.assign(this, { ls, keep, minIntervalMs, now });
    this.entries = new Map();
    this.busy = false;
    this.current = null;
  }

  fetch(id, offset) {
    return this.ls.call('GetCascadeTrajectoryGeneratorMetadata', { cascadeId: id, generatorMetadataOffset: offset }, 20000)
      .then(response => (Array.isArray(response?.generatorMetadata) ? response.generatorMetadata : []));
  }

  // Finds the end of the record without reading it from the start: a model call makes at least
  // one step, so the step count bounds it, and asking past the end costs next to nothing.
  async seek(id, steps) {
    let high = Math.max(0, steps), gap = 4;
    for (;;) {
      const offset = Math.max(0, high - gap);
      const list = await this.fetch(id, offset);
      if (list.length || offset === 0) return { offset: offset + list.length, calls: list.map(parseCall).filter(Boolean).slice(-this.keep) };
      high = offset;
      gap *= 2;
    }
  }

  // focus: { id, steps } of the conversation to describe. Returns the summary, or null.
  async refresh(focus) {
    if (!focus?.id) return (this.current = null);
    const now = this.now();
    let entry = this.entries.get(focus.id);
    // Rewinding a conversation shortens its record; start over rather than wait past its end.
    if (entry && focus.steps < entry.steps) { this.entries.delete(focus.id); entry = null; }
    const due = !entry || (focus.steps !== entry.steps && now - entry.at >= this.minIntervalMs);
    // Another look is still on its way: keep showing what there is rather than blank the rows.
    if (due && this.busy) return this.current;
    if (due) {
      this.busy = true;
      try {
        if (!entry) {
          entry = { ...await this.seek(focus.id, focus.steps), steps: focus.steps, at: now };
          this.entries.set(focus.id, entry);
          // Only the conversations in view are worth remembering.
          while (this.entries.size > 4) this.entries.delete(this.entries.keys().next().value);
        } else {
          const list = await this.fetch(focus.id, entry.offset);
          entry.offset += list.length;
          entry.calls = entry.calls.concat(list.map(parseCall).filter(Boolean)).slice(-this.keep);
          entry.steps = focus.steps;
          entry.at = now;
        }
      } finally { this.busy = false; }
    }
    this.current = entry ? summarizeCalls(entry.calls) : null;
    return this.current;
  }
}

export function compactTokens(value) {
  if (!Number.isFinite(value)) return '—';
  if (value < 1000) return String(Math.round(value));
  if (value < 10000) return `${(value / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  if (value < 1e6) return `${Math.round(value / 1000)}k`;
  return `${(value / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
}

// Context filling up is the worry, so its meter warms as it fills rather than as it empties.
export const contextTone = used => (used >= 0.9 ? 'bad' : used >= 0.75 ? 'warn' : 'info');

// Status rows for the conversation in view: a heading naming the model, how full its context is,
// and three small figures side by side so the panel grows by two lines, not five.
export function sessionRows(summary, focus, strings, language = 'en') {
  if (!summary) return [];
  const rows = [{ kind: 'head', label: summary.model || strings.hud_chat }];
  if (summary.contextUsed && summary.contextMax) {
    const used = Math.min(1, summary.contextUsed / summary.contextMax);
    rows.push({ label: strings.hud_context, level: used, tone: contextTone(used), value: `${compactTokens(summary.contextUsed)} / ${compactTokens(summary.contextMax)}` });
  }
  const zh = language === 'zhs';
  rows.push({
    kind: 'tiles',
    tiles: [
      { value: summary.speed == null ? '—' : String(Math.round(summary.speed)), label: strings.hud_speed },
      { value: summary.ttft == null ? '—' : `${summary.ttft < 10 ? summary.ttft.toFixed(1) : Math.round(summary.ttft)}${zh ? ' 秒' : 's'}`, label: strings.hud_ttft },
      { value: focus?.turnSteps == null ? '—' : String(focus.turnSteps), label: strings.hud_steps },
    ],
  });
  return rows;
}

// "1 running · 4m": how long the longest turn has been going, once that is worth saying.
export function agentsValue(facts, strings, language = 'en') {
  const base = facts.subagents ? fill(strings.hud_subagents, facts) : facts.running ? fill(strings.hud_running, facts) : strings.hud_idle;
  return facts.running && facts.longestRunMs >= 60000 ? `${base} · ${formatDuration(facts.longestRunMs, language)}` : base;
}
