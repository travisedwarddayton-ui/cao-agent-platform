// End-to-end verify the LangGraph commit refactor against prod.
//   1. Fresh preview on Bird Road 2026-05-07
//   2. Commit using the new LangGraph state machine
//   3. Independent live grid probe
// Expected: vision agent types $319.13 into Deposit #1 (real keys → Kendo
// dirty-check → journal Deposit 1 line gets created), verify_journal_line
// passes, vision_approve clicks the Approve dropdown, verify_grid sees
// "Approved", complete_audit writes a saved row to dss_approval_events.
import 'dotenv/config';
import { approveViaVision } from '../src/reconciliation/approve-via-vision.js';
import { closeMongo }       from '../src/db/mongo.js';
import { closeDriver }      from '../src/graph/driver.js';

(async () => {
  const user = {
    userId: 'travis-prod-test',
    name:   'Travis Dayton',
    email:  process.env.OPERATOR_EMAIL ?? 'travis@caobakerycafe.com',
  };

  console.log('═══ STEP 1/2: fresh preview ═══════════════════════════════════');
  const preview = await approveViaVision({
    mode:              'preview',
    date:              '2026-05-07',
    locations:         ['Bird Road'],
    user,
    previewTtlMinutes: 60,
  });
  console.log(`previewId=${preview.previewId}`);
  console.log(`saved=[${preview.saved.join(', ')}]  failed=[${preview.failed.join(', ')}]`);
  if (!preview.previewId) {
    console.error('no previewId returned — abort');
    process.exit(2);
  }

  console.log('\n═══ STEP 2/2: commit via LangGraph ═══════════════════════════');
  const t0 = Date.now();
  const commit = await approveViaVision({
    mode:      'commit',
    previewId: preview.previewId,
    date:      '2026-05-07',
    locations: ['Bird Road'],
    user,
  });
  console.log(`duration=${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log(`saved=[${commit.saved.join(', ')}]  failed=[${commit.failed.join(', ')}]`);
  for (const [loc, reason] of Object.entries(commit.reasons ?? {})) {
    console.log(`  ${loc}: ${reason}`);
  }
  if (commit.gridVerification) {
    for (const [loc, gv] of Object.entries(commit.gridVerification)) {
      console.log(`  grid ${loc}: approvalStatus=${gv.approvalStatus}`);
    }
  }
})()
  .catch(e => { console.error('FATAL:', e?.message ?? e); console.error(e?.stack); process.exitCode = 1; })
  .finally(async () => {
    await closeMongo().catch(() => {});
    await closeDriver().catch(() => {});
  });
