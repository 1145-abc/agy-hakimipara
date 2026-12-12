import { replay } from './fixtures/perf7-turn.mjs';

for (let i = 0; i < 3; i++) {
  for (const scenario of ['normal', 'submit', 'archive']) {
    const { first, returned, queued, writes, timeline } = await replay(scenario, {
      archiveMerge: true, backgroundArchive: true, observeSubmission: true,
    });
    console.log(JSON.stringify({ scenario, first, returned, queued, writes, lead: timeline.observedLeadMs }));
  }
}
