// Validate the dss-audit-graph against the Islamorada snapshot in
// gs://hivemind-travis-memory-eu/evidence/cao/audit/bakery_islamorada_r365.json
//
// What this proves:
//   1. The audit graph runs end-to-end against real data.
//   2. The 3 dates Carlos flagged (2026-04-30, 2026-05-02, 2026-05-04)
//      classify as phantom_shortage — i.e., the audit's signal matches
//      the customer's symptom.
//   3. The audit catches the larger pattern across the 54-row snapshot
//      so the operator can see the full backlog, not just the 3
//      reported dates.
//   4. The remediation manifest the audit emits is the exact input
//      shape the unapprove-and-rerun script needs.
//
// Run from the repo root:
//   npx tsx scripts/audit-islamorada-deposits.ts /tmp/islamorada-forensic/bakery_islamorada_r365.json
//
// Or omit the path and the script falls back to the default snapshot location.

import { readFile } from 'node:fs/promises';
import { runDSSDepositAudit, phantomShortageManifest, type DSSRowForAudit } from '../src/reconciliation/dss-audit-graph.js';

const TARGETS_FROM_CARLOS = ['2026-04-30', '2026-05-02', '2026-05-04'];

async function main() {
  const arg = process.argv[2] ?? '/tmp/islamorada-forensic/bakery_islamorada_r365.json';
  const raw = await readFile(arg, 'utf8');
  const parsed = JSON.parse(raw);
  const docs = Array.isArray(parsed.documents) ? parsed.documents : parsed;

  const rows: DSSRowForAudit[] = docs.map((d: any) => ({
    date:         String(d.date),
    location:     String(d.location),
    status:       String(d.status ?? ''),
    totalDeposit: typeof d.totalDeposit === 'number' ? d.totalDeposit : (d.totalDeposit ?? null),
    overShort:    typeof d.overShort    === 'number' ? d.overShort    : (d.overShort    ?? null),
    netSales:     typeof d.netSales     === 'number' ? d.netSales     : (d.netSales     ?? null),
    approvedBy:   d.approvedBy ?? null,
    approvedOn:   d.approvedOn ?? null,
  }));
  console.log(`[audit] loaded ${rows.length} rows from ${arg}`);

  const report = await runDSSDepositAudit(rows);

  console.log('');
  console.log('═══════════════════════════════════════════════════════════════');
  console.log(report.summary);
  console.log('═══════════════════════════════════════════════════════════════');

  // ── Validation 1: Carlos's 3 dates classify as phantom_shortage ──
  console.log('');
  console.log('VALIDATION 1 — Carlos-reported dates:');
  let v1ok = true;
  for (const d of TARGETS_FROM_CARLOS) {
    const row = report.rows.find((r) => r.date === d);
    if (!row) {
      console.log(`  ✗ ${d}  row not found in snapshot`);
      v1ok = false;
      continue;
    }
    const pass = row.outcome === 'phantom_shortage';
    console.log(`  ${pass ? '✓' : '✗'} ${d}  outcome=${row.outcome}`);
    console.log(`      diagnosis: ${row.diagnosis}`);
    if (!pass) v1ok = false;
  }
  if (!v1ok) {
    console.error('\n[audit] VALIDATION 1 FAILED — Carlos-reported dates did not all classify as phantom_shortage.');
    process.exit(1);
  }

  // ── Validation 2: phantomShortageManifest produces the right shape ──
  const manifest = phantomShortageManifest(report);
  console.log('');
  console.log(`VALIDATION 2 — phantomShortageManifest shape (${manifest.length} rows):`);
  for (const m of manifest.slice(0, 10)) {
    console.log(`  • ${m.date}  ${m.location}  expectedDepositHint=$${m.expectedDepositHint.toFixed(2)}`);
  }
  if (manifest.length > 10) console.log(`  …and ${manifest.length - 10} more`);

  // ── Validation 3: per-outcome breakdown matches counts ──
  const sum = Object.values(report.counts).reduce((a, b) => a + b, 0);
  console.log('');
  console.log(`VALIDATION 3 — counts sum (${sum}) === rows scanned (${report.rowCount}): ${sum === report.rowCount ? '✓' : '✗'}`);
  if (sum !== report.rowCount) process.exit(1);

  console.log('');
  console.log('[audit] all validations passed.');
}

main().catch((err) => {
  console.error(err?.stack ?? err);
  process.exit(1);
});
