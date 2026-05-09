// Read-only smoke against PRODUCTION Mongo + Neo4j: invokes runReconciliation
// (the same function the dashboard's /api/ops/reconciliation calls) and prints
// the per-location / per-date match status. No writes; no deposits posted.
// Used 2026-05-09 to verify Amy's reconciliation backlog is reconcile-able
// after the day's Mongo + Neo4j wire-ups.
//
// Usage:
//   MONGO_URI=mongodb://cao:REDACTED_NEO4J_PASSWORD@34.150.223.29:27017/cao_platform?authSource=admin \
//   NEO4J_URI=bolt://34.150.223.29:7687 \
//   NEO4J_USER=neo4j NEO4J_PASSWORD=REDACTED_NEO4J_PASSWORD \
//     npx tsx scripts/smoke-recon-prod.ts [days]

import { runReconciliation } from '../src/reconciliation/engine.js';
import { closeMongo } from '../src/db/mongo.js';
import { closeDriver } from '../src/graph/driver.js';

const days = Math.max(1, Math.min(Number(process.argv[2] ?? 14), 30));

async function main() {
  console.log(`[smoke-recon] running runReconciliation(${days}) against prod`);
  const t0 = Date.now();
  const summary = await runReconciliation(days);
  const ms = Date.now() - t0;

  console.log(`\n[smoke-recon] fetched in ${ms}ms — ${summary.records.length} (location, date) cells`);
  console.log(`              date range: ${summary.dateRange.from} → ${summary.dateRange.to}\n`);

  console.log('  byStatus:');
  for (const [k, v] of Object.entries(summary.byStatus)) {
    console.log(`    ${k.padEnd(18)} ${v}`);
  }

  console.log('\n  byLocation (sorted by mismatched-day count desc):');
  const locs = [...summary.byLocation]
    .sort((a, b) => (a.matchRate - b.matchRate));
  console.log('    location              matchRate  totalDelta   worstDate    worstDelta');
  console.log('    -------------------- ---------  ----------   ----------   ----------');
  for (const l of locs) {
    // engine.ts returns matchRate already as a 0–100 percentage (one decimal),
    // not a 0–1 fraction — see src/reconciliation/engine.ts:187. Don't *100.
    const mr = l.matchRate.toFixed(1) + '%';
    const td = l.totalDelta.toFixed(2);
    console.log(
      `    ${l.location.padEnd(20)} ${mr.padStart(8)}   ${td.padStart(10)}   ${(l.worstDate ?? '-').padEnd(10)}   ${(l.worstDelta?.toFixed(2) ?? '-').padStart(10)}`,
    );
  }

  console.log('\n  Sample of unmatched / pending rows (first 20):');
  const interesting = summary.records.filter(r => r.status !== 'matched');
  for (const r of interesting.slice(0, 20)) {
    const t = r.toastRevenue?.toFixed(2) ?? '-';
    const r365 = r.r365NetSales?.toFixed(2) ?? '-';
    const d = r.delta?.toFixed(2) ?? '-';
    console.log(
      `    ${r.date}  ${r.location.padEnd(20)} ${r.status.padEnd(16)}  toast=${t.padStart(9)}  r365=${r365.padStart(9)}  Δ=${d.padStart(9)}`,
    );
  }
  if (interesting.length > 20) {
    console.log(`    ... and ${interesting.length - 20} more`);
  }
}

main()
  .catch(err => {
    console.error('[smoke-recon] FAILED:', err.message);
    console.error(err.stack);
    process.exit(1);
  })
  .finally(async () => {
    await closeMongo().catch(() => {});
    await closeDriver().catch(() => {});
  });
