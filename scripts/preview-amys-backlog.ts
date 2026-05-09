// Read-only preview against PROD R365 + Toast for the 6 net-sales-balanced
// rows we identified in scripts/count-approvable.ts on 2026-05-09. Runs the
// full accounting gate (journal D=C, Toast/R365 net match, strict-zero
// coherence, form health) plus a vision-agent dryRun, with NO R365 clicks.
// Each batch persists a `previewBundle` to Mongo (TTL 60min) — those would
// be the inputs to a real commit if/when Travis decides to proceed.
import 'dotenv/config';
import { approveViaVision } from '../src/reconciliation/approve-via-vision.js';
import { closeMongo }       from '../src/db/mongo.js';

interface Batch {
  date:      string;
  locations: string[];
}

const BATCHES: Batch[] = [
  { date: '2026-04-26', locations: ['Islamorada'] },
  { date: '2026-04-29', locations: ['Islamorada'] },
  { date: '2026-05-07', locations: ['Bird Road', 'Islamorada', 'Pinecrest', 'Quail Roost'] },
];

(async () => {
  const user = {
    userId: 'travis-prod-test',
    name:   'Travis Dayton',
    email:  process.env.OPERATOR_EMAIL ?? 'travis@caobakerycafe.com',
  };

  console.log(`[preview] simulating ${BATCHES.reduce((n, b) => n + b.locations.length, 0)} candidate rows across ${BATCHES.length} dates`);
  console.log(`[preview] user=${user.email}\n`);

  const results: Array<{
    date:     string;
    location: string;
    status:   'ready' | 'failed' | 'error';
    reason:   string;
    previewId?: string;
  }> = [];

  for (const batch of BATCHES) {
    console.log(`\n══ ${batch.date}  (${batch.locations.join(', ')}) ══════════════════════════════════════`);
    try {
      const t0 = Date.now();
      const r  = await approveViaVision({
        mode:              'preview',
        date:              batch.date,
        locations:         batch.locations,
        user,
        previewTtlMinutes: 60,
      });
      const ms = Date.now() - t0;

      console.log(`  previewId: ${r.previewId ?? '(none)'}`);
      console.log(`  saved:     [${r.saved.join(', ')}]`);
      console.log(`  failed:    [${r.failed.join(', ')}]`);
      console.log(`  duration:  ${(ms / 1000).toFixed(1)}s`);

      for (const loc of batch.locations) {
        const reason = r.reasons[loc] ?? '(no reason recorded)';
        if (r.saved.includes(loc)) {
          results.push({ date: batch.date, location: loc, status: 'ready', reason, previewId: r.previewId });
        } else {
          results.push({ date: batch.date, location: loc, status: 'failed', reason });
        }
        console.log(`    ${loc.padEnd(20)} ${(r.saved.includes(loc) ? '✓ READY' : '✗ FAIL').padEnd(8)}  ${reason}`);
      }
    } catch (err: any) {
      console.log(`  ERROR: ${err?.message ?? err}`);
      for (const loc of batch.locations) {
        results.push({ date: batch.date, location: loc, status: 'error', reason: err?.message ?? String(err) });
      }
    }
  }

  console.log('\n' + '═'.repeat(78));
  console.log('PREVIEW SUMMARY (no R365 clicks were made)');
  console.log('═'.repeat(78));
  console.log('Date'.padEnd(13) + 'Location'.padEnd(20) + 'Status'.padEnd(10) + 'Reason');
  console.log('-'.repeat(78));
  for (const x of results) {
    const tag = x.status === 'ready' ? '✓ ready' : x.status === 'failed' ? '✗ failed' : '! error';
    console.log(x.date.padEnd(13) + x.location.padEnd(20) + tag.padEnd(10) + x.reason.slice(0, 38));
  }
  const ready = results.filter(r => r.status === 'ready').length;
  console.log('-'.repeat(78));
  console.log(`Ready to commit: ${ready}/${results.length}`);

  await closeMongo().catch(() => {});
})().catch(async (e) => {
  console.error('FATAL:', e?.message ?? e);
  await closeMongo().catch(() => {});
  process.exit(1);
});
