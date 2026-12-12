// Which model answers, shared by her comments and her chat. The user lists models in the order
// to try them; when one is out of quota, overloaded or gone, the next one takes over, and the
// tired one rests for a while before anyone asks it again.
import { modelFamily } from './director.mjs';

const MINUTE = 60000, HOUR = 60 * MINUTE;
export const COOLDOWN_MS = { rate: 10 * MINUTE, overload: 2 * MINUTE, missing: 6 * HOUR };

// Why a call failed, which decides what happens next:
//   rate: out of quota or rate limited, rest 10 minutes. overload: a server hiccup or timeout,
//   rest 2 minutes. missing: no such model here, rest 6 hours. fatal: the request or the
//   account is the problem, so another model would fail the same way.
export function classifyError(error) {
  const status = Number(error?.status) || 0, code = String(error?.code || '').toLowerCase();
  const text = `${error?.message || ''} ${error?.detail || ''}`;
  if (status === 429 || code === 'resource_exhausted' || /quota|exhaust|rate.?limit|too many requests/i.test(text)) return 'rate';
  if (status === 404 || code === 'not_found' || /model\b.*\b(not found|unavailable|unsupported|unknown)|(unknown|invalid|unsupported) model/i.test(text)) return 'missing';
  if ([400, 401, 403].includes(status) || ['invalid_argument', 'unauthenticated', 'permission_denied', 'failed_precondition'].includes(code)) return 'fatal';
  return 'overload';
}

// Quick, cheap models first among the extras: a pet does not need a deep thinker.
const quickness = label => (/flash|hydrogen|lite|mini|nano/i.test(label) ? 2 : 0) + (/\((low|minimal)\)/i.test(label) ? 1 : 0) - (/\((x?high|max)\)/i.test(label) ? 1 : 0);

// The models the user listed, as the server knows them. Names it does not know are left out.
export function resolveList(models, list = []) {
  const out = [];
  for (const name of list) {
    const model = models.resolve(name);
    if (model && !out.some(seen => seen.id === model.id)) out.push(model);
  }
  return out;
}

// The models to try, in order: the user's list, then, if they allow it, other Gemini models that
// still have quota, quick ones first. Resting models wait their turn, unless every one is resting.
export function candidateModels(configs, chosen, cooldowns, now, { others = true } = {}) {
  const listed = (Array.isArray(chosen) ? chosen : [chosen]).filter(Boolean);
  const restingUntil = model => cooldowns.get(model.id)?.until || 0;
  const extras = others ? configs
    .filter(model => !listed.some(pick => pick === model || pick.id === model.id) && modelFamily(model.label) === 'gemini')
    .sort((a, b) => quickness(b.label) - quickness(a.label) || (b.remaining ?? 1) - (a.remaining ?? 1)) : [];
  const order = [...listed, ...extras].filter(model => model.remaining !== 0);
  const ready = order.filter(model => restingUntil(model) <= now);
  if (ready.length) return ready;
  // Nobody is awake: wake the one closest to waking rather than give up.
  return order.sort((a, b) => restingUntil(a) - restingUntil(b)).slice(0, 1);
}

// Puts a model at the top of the list, keeping the rest in their order.
export function promote(list, label) {
  return [label, ...list.filter(name => name !== label)];
}
