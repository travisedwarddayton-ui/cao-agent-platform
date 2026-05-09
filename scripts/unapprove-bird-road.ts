// Revert: unapprove Bird Road 2026-05-07 after the 2026-05-09 commit went
// through with Deposit1=0 / OverShort=-339.16 — same phantom-shortage bug
// the deposit-write fix was supposed to prevent. Restores the row to
// "In Progress / Unapproved" so books are no worse than pre-commit while
// we investigate the writeDepositInPlace regression.
import 'dotenv/config';
import { probeUnapprove } from '../src/reconciliation/dss-workflow.js';

(async () => {
  console.log('[unapprove] Bird Road 2026-05-07 — calling probeUnapprove...');
  const result = await probeUnapprove('2026-05-07', 'Bird Road');
  console.log(JSON.stringify(result, null, 2));
})().catch(e => { console.error(e); process.exit(1); });
