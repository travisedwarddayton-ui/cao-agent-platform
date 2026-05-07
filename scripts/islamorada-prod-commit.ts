// Production COMMIT for one previewId. This is the real R365 write.
//
// Flow inside approveViaVision(mode='commit'):
//   1. Atomically consume the preview bundle (race-safe)
//   2. Re-run the gate fresh — must match the bundle's snapshot to the cent
//   3. Run vision agent with dryRun=false — real clicks happen
//   4. Re-pull R365 grid up to 3 times — must show approvalStatus='Approved'
//
// Refusal at step 2 means R365/Toast state moved between preview and commit
// (e.g. operator edited, sync re-ran). The fix is to re-preview, not retry.
//
// Usage: tsx scripts/islamorada-prod-commit.ts <previewId> <date>

import 'dotenv/config';
import { approveViaVision } from '../src/reconciliation/approve-via-vision.js';
import { closeMongo } from '../src/db/mongo.js';

const previewId = process.argv[2];
const date      = process.argv[3];
if (!previewId || !date) {
  console.error('usage: tsx scripts/islamorada-prod-commit.ts <previewId> <date>');
  process.exit(2);
}

(async () => {
  const user = {
    userId: 'travis-prod-test',
    name:   'Travis Dayton',
    email:  process.env.OPERATOR_EMAIL ?? 'travis@caobakerycafe.com',
  };

  console.log(`[prod-commit] previewId=${previewId}`);
  console.log(`[prod-commit] date=${date}  user=${user.email}`);
  console.log(`[prod-commit] this is a REAL R365 approval write\n`);

  const t0 = Date.now();
  try {
    const result = await approveViaVision({
      mode:      'commit',
      date,
      locations: ['Islamorada'],
      user,
      previewId,
    });
    const ms = Date.now() - t0;

    console.log('\n' + '═'.repeat(78));
    console.log('COMMIT RESULT');
    console.log('═'.repeat(78));
    console.log(`  duration:         ${(ms / 1000).toFixed(1)}s`);
    console.log(`  saved:            ${result.saved.length > 0 ? result.saved.join(', ') : '(none)'}`);
    console.log(`  failed:           ${result.failed.length > 0 ? result.failed.join(', ') : '(none)'}`);
    for (const [loc, reason] of Object.entries(result.reasons)) {
      console.log(`  ${loc}: ${reason}`);
    }
    if (result.gridVerification) {
      console.log(`\n  grid verification:`);
      for (const [loc, v] of Object.entries(result.gridVerification)) {
        console.log(`    ${loc}: ${v.approvalStatus}  (verifiedAt ${v.verifiedAt})`);
      }
    }

    const success = result.saved.includes('Islamorada');
    console.log('\n' + (success ? '✓ COMMIT SUCCEEDED — R365 row is approved' : '✗ COMMIT DID NOT SUCCEED — see reasons above'));
    await closeMongo().catch(() => {});
    process.exit(success ? 0 : 1);
  } catch (err: any) {
    console.error(`FATAL: ${err?.message ?? err}`);
    await closeMongo().catch(() => {});
    process.exit(1);
  }
})();
