// Serialize annotations per endpoint/conversation. No titles, ids or tokens enter metrics.
const lanes = new Map();
const superseded = { ok: false, superseded: true };

export function archiveWriter(write, { merge = true, timeline = {} } = {}) {
  let lane, key, generation;
  const current = () => lane && lane.generation === generation;
  function release() {
    if (!lane) return;
    lane.users--;
    if (!lane.users && !lane.tail) lanes.delete(key);
    lane = null;
  }
  function bind(endpoint, id) {
    const next = JSON.stringify([endpoint.address, id]);
    if (lane && next === key) return;
    release();
    key = next;
    lane = lanes.get(key) ?? { generation: 0, version: 0, users: 0 };
    lanes.set(key, lane);
    lane.users++;
    generation = ++lane.generation;
  }

  function update(endpoint, id, archived, options = {}, reapply = false) {
    bind(endpoint, id);
    if (!current()) return Promise.resolve(superseded);
    const owner = lane;
    const epoch = generation;
    const signature = JSON.stringify([epoch, archived, options.title, options.tags]);
    if (merge && !reapply && owner.tail && owner.signature === signature) {
      timeline.mergedWrites = (timeline.mergedWrites || 0) + 1;
      return owner.tail;
    }
    const version = ++owner.version;
    const valid = () => owner.generation === epoch && owner.version === version;
    const perform = async () => {
      if (!valid()) return superseded;
      const start = Date.now();
      timeline.archiveWrites = (timeline.archiveWrites || 0) + 1;
      let result;
      try {
        result = await write(endpoint, id, archived, options, valid);
      } catch {
        result = { ok: false };
      } finally {
        timeline.archiveMs = (timeline.archiveMs || 0) + Date.now() - start;
      }
      if (valid() && !result?.ok) timeline.archiveFailures = (timeline.archiveFailures || 0) + 1;
      timeline.refreshStats?.();
      if (!valid()) return superseded;
      return result;
    };
    const nextKey = key;
    const pending = (owner.tail || Promise.resolve()).then(perform).finally(() => {
      if (owner.tail !== pending) return;
      owner.tail = null;
      if (!owner.users) lanes.delete(nextKey);
    });
    owner.signature = signature;
    owner.tail = pending;
    return pending;
  }
  return { bind, update, release, current };
}

// Diagnostic only. A disk append must identify the exact new USER_INPUT and its response.
// No callbacks, cursor advancement, extra model requests or tool dispatch during submission.
export function observePendingSubmit({ baseline, read, watch, prompt, cancelled, timeline }) {
  const from = baseline.length;
  const previous = baseline.at(-1);
  if (!previous || !prompt) return () => {};
  let closed = false, invalid = false, observedAt = 0, candidate, watcher;
  const inspect = () => {
    if (invalid || cancelled()) return;
    const entries = read();
    if (entries !== baseline || entries.length < from || entries[from - 1] !== previous) {
      invalid = true;
      return;
    }
    const input = entries[from];
    if (!input) return;
    if (input.type !== 'USER_INPUT' || input.content !== prompt
      || !(Number(input.step_index) > Number(previous.step_index))) {
      invalid = true;
      return;
    }
    for (let i = from + 1; i < entries.length; i++) {
      const row = entries[i];
      if (row.type === 'USER_INPUT' || row.type === 'ERROR_MESSAGE') {
        invalid = true;
        return;
      }
      if (!observedAt && row.type === 'PLANNER_RESPONSE' && !row.tool_calls?.length
        && Number(row.step_index) > Number(input.step_index) && typeof row.content === 'string' && row.content.trim()) {
        observedAt = Date.now();
        candidate = row;
      }
    }
    if (candidate && !entries.includes(candidate, from + 1)) invalid = true;
  };
  const timer = setTimeout(async () => {
    try {
      watcher = watch();
      while (!closed && !invalid && !cancelled()) {
        inspect();
        if (invalid || observedAt) break;
        await watcher.wait(150);
      }
    } catch { invalid = true; }
    finally { watcher?.close(); }
  }, 80);
  return confirmedAt => {
    closed = true;
    clearTimeout(timer);
    watcher?.close();
    if (!confirmedAt || cancelled() || !observedAt || observedAt >= confirmedAt) return;
    try { inspect(); } catch { return; }
    if (invalid) return;
    timeline.observed = 1;
    timeline.observedLeadMs = confirmedAt - observedAt;
  };
}
