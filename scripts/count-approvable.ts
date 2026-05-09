// Read-only one-off (2026-05-09): count R365 rows in the recent window that
// are simultaneously (a) In Progress on R365 and (b) net-sales-balanced —
// Toast revenue == R365 netSales to the cent. This is the *fast* approvable
// set Amy can clear today: the engine has already proven Toast/R365 tie, so
// the only remaining gates (journal D=C, strict-zero coherence) get checked
// live by Playwright when she clicks Approve.
//
// Engine note: src/reconciliation/engine.ts:126-127 marks any In-Progress
// row as `r365_pending` regardless of whether netSales tie, so we must
// filter on the `delta` field rather than on `status === 'matched'`.
import { runReconciliation } from '../src/reconciliation/engine.js';
import { closeMongo }         from '../src/db/mongo.js';
import { closeDriver }        from '../src/graph/driver.js';

const TOL = 0.005; // half a cent — same threshold engine.ts uses for absolute equality

async function main() {
  const summary = await runReconciliation(14);
  const records = summary.records;

  const inProgress  = records.filter(r => r.status === 'r365_pending');
  const balanced    = inProgress.filter(r => r.delta != null && Math.abs(r.delta) < TOL);
  const offByPennies = inProgress.filter(r => r.delta != null && Math.abs(r.delta) >= TOL && Math.abs(r.delta) < 1);
  const offByDollars = inProgress.filter(r => r.delta != null && Math.abs(r.delta) >= 1);

  console.log(`window: ${summary.dateRange.from} → ${summary.dateRange.to}`);
  console.log(`In-Progress (r365_pending) rows total:                 ${inProgress.length}`);
  console.log(`  └─ net-sales balanced to the cent (Δ < $0.005):      ${balanced.length}   ← approvable today`);
  console.log(`  └─ off by pennies ($0.005 ≤ Δ < $1):                  ${offByPennies.length}`);
  console.log(`  └─ off by dollars (Δ ≥ $1):                          ${offByDollars.length}`);

  console.log('\napprovable today:');
  console.log('  date        location              netSales      Δ');
  for (const r of balanced.sort((a, b) => (a.date + a.location).localeCompare(b.date + b.location))) {
    console.log(
      `  ${r.date}  ${r.location.padEnd(20)} ${(r.r365NetSales ?? 0).toFixed(2).padStart(9)}   ${(r.delta ?? 0).toFixed(2).padStart(7)}`,
    );
  }

  if (offByPennies.length) {
    console.log('\noff-by-pennies (Amy can usually still approve — typical rounding):');
    for (const r of offByPennies) {
      console.log(`  ${r.date}  ${r.location.padEnd(20)} Δ=${(r.delta ?? 0).toFixed(2)}`);
    }
  }
  if (offByDollars.length) {
    console.log('\noff-by-dollars (need investigation before approval):');
    for (const r of offByDollars) {
      console.log(`  ${r.date}  ${r.location.padEnd(20)} Δ=${(r.delta ?? 0).toFixed(2)}`);
    }
  }
}

main()
  .catch(err => { console.error(err); process.exit(1); })
  .finally(async () => { await closeMongo().catch(() => {}); await closeDriver().catch(() => {}); });
