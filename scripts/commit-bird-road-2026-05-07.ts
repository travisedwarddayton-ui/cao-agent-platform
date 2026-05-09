// Real commit: approve Bird Road 2026-05-07 (netSales $2,127.72) using the
// previewBundle from scripts/preview-amys-backlog.ts. This will:
//   1. Atomically consume the bundle (race-safe; one-shot)
//   2. Re-run all 4 gates fresh and diff against the snapshot
//   3. writeDepositInPlace($2127.72) — PUT Deposit1 + dm_TotalDeposit + base
//   4. Vision agent clicks Approve live (no dryRun)
//   5. Grid verify until ApprovalStatus flips to "Approved"
//   6. Audit events on both sides of the Playwright run
//
// First auto-approval against Amy's backlog post-Cloud-Run-blackout
// (2026-05-09). Bird Road is the only row of 6 candidates that passed
// preview cleanly.
import 'dotenv/config';
import { approveViaVision } from '../src/reconciliation/approve-via-vision.js';
import { closeMongo }       from '../src/db/mongo.js';

const PREVIEW_ID = '0cee165d-bd26-4e28-85c0-f8d40a5ed697';
const DATE       = '2026-05-07';
const LOCATION   = 'Bird Road';

(async () => {
  const user = {
    userId: 'travis-prod-test',
    name:   'Travis Dayton',
    email:  process.env.OPERATOR_EMAIL ?? 'travis@caobakerycafe.com',
  };

  console.log(`[commit] previewId=${PREVIEW_ID}`);
  console.log(`[commit] date=${DATE}  location=${LOCATION}  user=${user.email}`);
  console.log(`[commit] starting Playwright + R365 login...\n`);

  const t0 = Date.now();
  const result = await approveViaVision({
    mode:      'commit',
    previewId: PREVIEW_ID,
    date:      DATE,
    locations: [LOCATION],
    user,
  });
  const ms = Date.now() - t0;

  console.log('\n' + '═'.repeat(78));
  console.log('COMMIT RESULT');
  console.log('═'.repeat(78));
  console.log(`duration: ${(ms / 1000).toFixed(1)}s`);
  console.log(`saved:    [${result.saved.join(', ')}]`);
  console.log(`failed:   [${result.failed.join(', ')}]`);
  for (const [loc, reason] of Object.entries(result.reasons ?? {})) {
    console.log(`  ${loc}: ${reason}`);
  }

  if (result.saved.includes(LOCATION)) {
    console.log(`\n✓ ${LOCATION} ${DATE} approved — books closed at netSales $2,127.72, Over/Short $0.00`);
  } else {
    console.log(`\n✗ commit refused — see logs above`);
    process.exit(2);
  }

  await closeMongo().catch(() => {});
})().catch(async (e) => {
  console.error('FATAL:', e?.message ?? e);
  console.error(e?.stack);
  await closeMongo().catch(() => {});
  process.exit(1);
});
