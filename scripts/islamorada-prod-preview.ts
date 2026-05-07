// Production preview for Islamorada APPROVE-eligible rows.
//
// Calls approveViaVision with mode='preview' for each date, which:
//   1. Logs into R365
//   2. Runs the accounting gate (Toast coherence + journal balance + form health)
//   3. Runs the vision agent in dryRun=true (no real clicks)
//   4. Persists the AccountingDiagnostics snapshot to Mongo
//   5. Returns a previewId per batch
//
// No R365 mutation. The previewId can then be passed to a separate
// commit invocation (within 15 min TTL) to do the real approval.
//
// Usage:
//   tsx scripts/islamorada-prod-preview.ts                            # all 9 APPROVE dates
//   tsx scripts/islamorada-prod-preview.ts 2026-04-28                 # one date
//   tsx scripts/islamorada-prod-preview.ts 2026-04-28,2026-05-04      # several dates

import 'dotenv/config';
import { approveViaVision } from '../src/reconciliation/approve-via-vision.js';
import { closeMongo } from '../src/db/mongo.js';

const APPROVE_DATES = [
  '2026-04-17', '2026-04-20', '2026-04-23', '2026-04-25', '2026-04-27',
  '2026-04-28', '2026-04-30', '2026-05-02', '2026-05-04',
];

(async () => {
  const arg = process.argv[2];
  const dates = arg ? arg.split(',').map(s => s.trim()) : APPROVE_DATES;

  const user = {
    userId: 'travis-prod-test',
    name:   'Travis Dayton',
    email:  process.env.OPERATOR_EMAIL ?? 'travis@caobakerycafe.com',
  };

  console.log(`[prod-preview] dates=${dates.length}  user=${user.email}`);
  console.log(`[prod-preview] dates=[${dates.join(', ')}]\n`);

  const previews: Array<{ date: string; previewId: string; saved: string[]; failed: string[]; reason: string }> = [];

  for (const date of dates) {
    console.log(`\n══ ${date} ══════════════════════════════════════════════`);
    try {
      const t0 = Date.now();
      const result = await approveViaVision({
        mode:      'preview',
        date,
        locations: ['Islamorada'],
        user,
        previewTtlMinutes: 60, // longer than default 15min so we have time to commit
      });
      const ms = Date.now() - t0;

      const saved  = result.saved;
      const failed = result.failed;
      const reason = result.reasons['Islamorada'] ?? '(no reason)';

      console.log(`  previewId:  ${result.previewId}`);
      console.log(`  saved:      ${saved.length > 0 ? saved.join(', ') : '(none)'}`);
      console.log(`  failed:     ${failed.length > 0 ? failed.join(', ') : '(none)'}`);
      console.log(`  reason:     ${reason}`);
      console.log(`  duration:   ${(ms / 1000).toFixed(1)}s`);

      previews.push({
        date,
        previewId: result.previewId ?? '(none)',
        saved,
        failed,
        reason,
      });
    } catch (err: any) {
      console.log(`  ERROR: ${err?.message ?? err}`);
      previews.push({ date, previewId: 'ERROR', saved: [], failed: ['Islamorada'], reason: err?.message ?? String(err) });
    }
  }

  console.log('\n' + '═'.repeat(78));
  console.log('PREVIEW SUMMARY');
  console.log('═'.repeat(78));
  console.log('Date'.padEnd(13) + 'PreviewId'.padEnd(40) + 'Status');
  console.log('-'.repeat(78));
  for (const p of previews) {
    const status = p.saved.includes('Islamorada') ? '✓ ready to commit'
                 : p.failed.includes('Islamorada') ? '✗ ' + p.reason.slice(0, 35)
                 : '?';
    console.log(p.date.padEnd(13) + p.previewId.padEnd(40) + status);
  }
  console.log('-'.repeat(78));
  const ready = previews.filter(p => p.saved.includes('Islamorada'));
  console.log(`Ready to commit: ${ready.length}/${previews.length}`);

  if (ready.length > 0) {
    console.log(`\nNext step (after you verify the preview snapshots):`);
    console.log(`  Each previewId is good for 60 minutes from creation.`);
    console.log(`  Commit invocation pattern:`);
    console.log(`    approveViaVision({ mode:'commit', previewId:'<id>', date:'<date>', locations:['Islamorada'], user })`);
  }

  await closeMongo().catch(() => {});
})().catch(async (e) => {
  console.error('FATAL:', e?.message ?? e);
  await closeMongo().catch(() => {});
  process.exit(1);
});
