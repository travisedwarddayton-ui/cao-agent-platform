// Verify the deposit_line_missing fix: commit using the previewBundle from
// step 1 of the verification run. Expected outcome: writeDepositInPlace
// PUTs Deposit1=$319.13 (form layer), then the orchestrator detects
// depositLineFound:false and aborts BEFORE the vision agent clicks Approve.
// Row stays Unapproved.
//
// Properly closes Mongo + the Playwright/driver pool on exit so the process
// doesn't hang the way the inline tsx -e form did.
import 'dotenv/config';
import { approveViaVision } from '../src/reconciliation/approve-via-vision.js';
import { closeMongo }       from '../src/db/mongo.js';
import { closeDriver }      from '../src/graph/driver.js';

const PREVIEW_ID = process.argv[2];
if (!PREVIEW_ID) {
  console.error('usage: tsx scripts/verify-commit-bird-road.ts <previewId>');
  process.exit(2);
}

(async () => {
  console.log(`[verify-commit] previewId=${PREVIEW_ID}`);
  const t0 = Date.now();
  const r  = await approveViaVision({
    mode:      'commit',
    previewId: PREVIEW_ID,
    date:      '2026-05-07',
    locations: ['Bird Road'],
    user: { userId: 'travis-prod-test', name: 'Travis Dayton', email: 'travis@caobakerycafe.com' },
  });
  console.log(`\n[verify-commit] duration: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log(`saved:   [${r.saved.join(', ')}]`);
  console.log(`failed:  [${r.failed.join(', ')}]`);
  for (const [loc, reason] of Object.entries(r.reasons ?? {})) {
    console.log(`  ${loc}: ${reason}`);
  }

  const expected = 'deposit_line_missing';
  const got      = r.reasons?.['Bird Road'] ?? '';
  const matches  = got.includes(expected);
  console.log(`\nexpected reason to include: "${expected}"`);
  console.log(`actual:                       "${got.slice(0, 120)}"`);
  console.log(matches ? '✓ FIX VERIFIED — commit aborted as designed' : '✗ commit did not abort with the expected reason');
})()
  .catch(e => { console.error(e); process.exitCode = 1; })
  .finally(async () => {
    await closeMongo().catch(() => {});
    await closeDriver().catch(() => {});
  });
