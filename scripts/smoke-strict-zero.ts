// Smoke test: load 7d of strict-zero inputs once and run the gate against
// every In Progress R365 row. Compares to the looser candidates script —
// the strict gate should refuse strictly more rows. Used to confirm the
// helper behaves before we ship the new approve endpoint.

import 'dotenv/config';
import { getR365RowsInRange } from '../src/r365/store.js';
import {
  loadStrictZeroInputs,
  strictZeroCheck,
} from '../src/reconciliation/strict_zero_check.js';

const today  = () => new Date().toISOString().slice(0, 10);
const daysAgo = (d: number) => new Date(Date.now() - d * 86400000).toISOString().slice(0, 10);

(async () => {
  const dateFrom = daysAgo(7);
  const dateTo   = today();

  console.log(`\n  CAO — strict-zero gate smoke test`);
  console.log(`  Window: ${dateFrom} → ${dateTo}\n`);

  const [inputs, r365Rows] = await Promise.all([
    loadStrictZeroInputs(dateFrom, dateTo),
    getR365RowsInRange(dateFrom, dateTo),
  ]);

  const inProgress = r365Rows.filter(r => r.status === 'In Progress');
  console.log(`  ${inProgress.length} In Progress rows`);

  let pass = 0;
  const refuseCounts: Record<string, number> = {};
  for (const r of inProgress) {
    const result = strictZeroCheck(r.location, r.date, inputs, {
      netSales:     r.netSales,
      totalDeposit: r.totalDeposit ?? 0,
      overShort:    r.overShort ?? 0,
      status:       r.status,
    });
    if (result.ok) {
      pass++;
      console.log(`    ✓ ${r.location.padEnd(16)} ${r.date}  expected=$${result.expectedDeposit?.toFixed(2)}`);
    } else {
      refuseCounts[result.reasonCode] = (refuseCounts[result.reasonCode] ?? 0) + 1;
    }
  }

  console.log(`\n  ✓ STRICT-ZERO PASS: ${pass}`);
  console.log(`  ✗ REFUSED:`);
  for (const [code, n] of Object.entries(refuseCounts).sort((a, b) => b[1] - a[1])) {
    console.log(`      ${String(n).padStart(3)}× ${code}`);
  }
  process.exit(0);
})().catch(e => { console.error(e?.stack || e?.message); process.exit(1); });
