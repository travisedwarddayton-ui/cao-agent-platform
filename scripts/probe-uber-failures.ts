// Read-only diagnostic against prod Mongo. Pulls the most recent N Uber
// reconciliation audit docs and bucketises by terminal status + reasonCode.
// Also prints the 5 most recent FAILED rows in full (sans verbose nested
// arrays) so we can see which node the failure came from.
//
// Usage:
//   MONGO_URI=mongodb://cao:REDACTED_NEO4J_PASSWORD@34.150.223.29:27017/cao_platform?authSource=admin \
//     npx tsx scripts/probe-uber-failures.ts [limit]

import 'dotenv/config';
import { closeMongo, getDb } from '../src/db/mongo.js';

const LIMIT = Math.max(5, Math.min(Number(process.argv[2] ?? 30), 200));

function isFailed(d: any): boolean {
  return d.status === 'refused' || d.status === 'escalated' || d.status === 'pending';
}

async function main(): Promise<void> {
  const db  = await getDb();
  const col = db.collection('uber_reconciliation_events');
  const total = await col.estimatedDocumentCount();
  console.log(`[probe] collection size ≈ ${total}\n`);

  const docs = await col.find({}, { projection: { plan: 0, uberPayout: 0 } })
                        .sort({ startedAt: -1 })
                        .limit(LIMIT)
                        .toArray();
  console.log(`[probe] pulled most recent ${docs.length} docs\n`);

  // Status buckets
  const byStatus: Record<string, number> = {};
  for (const d of docs) byStatus[d.status] = (byStatus[d.status] ?? 0) + 1;
  console.log('  byStatus:');
  for (const [k, v] of Object.entries(byStatus)) console.log(`    ${k.padEnd(12)} ${v}`);

  // reasonCode buckets (only on terminal failures + pending stragglers)
  const byReason: Record<string, number> = {};
  for (const d of docs) {
    if (!isFailed(d)) continue;
    const key = d.reasonCode ?? '(null)';
    byReason[key] = (byReason[key] ?? 0) + 1;
  }
  console.log('\n  byReasonCode (failed/pending only):');
  for (const [k, v] of Object.entries(byReason).sort((a, b) => b[1] - a[1])) {
    console.log(`    ${k.padEnd(48)} ${v}`);
  }

  // Most recent failures, expanded
  const failures = docs.filter(isFailed).slice(0, 8);
  console.log(`\n  Most recent ${failures.length} failures:\n`);
  for (const d of failures) {
    console.log(`  ─ ${d._id} (attempt ${d.attemptNumber})`);
    console.log(`    location:   ${d.locationCode}`);
    console.log(`    period:     ${d.payPeriodStart} → ${d.payPeriodEnd}`);
    console.log(`    triggeredBy ${d.triggeredByName ?? d.triggeredBy} <${d.triggeredByEmail ?? ''}>`);
    console.log(`    startedAt   ${d.startedAt?.toISOString?.() ?? d.startedAt}`);
    console.log(`    completedAt ${d.completedAt?.toISOString?.() ?? d.completedAt}`);
    console.log(`    status      ${d.status}`);
    console.log(`    outcome     ${d.outcome}`);
    console.log(`    reasonCode  ${d.reasonCode}`);
    console.log(`    reason      ${(d.reason ?? '').slice(0, 400)}`);
    console.log(`    r365Bd      ${d.r365Bd ? `${d.r365Bd.bdNumber} (${d.r365Bd.status})` : '(none)'}`);
    console.log('');
  }
}

main()
  .catch(err => {
    console.error('[probe] FAILED:', err.message);
    console.error(err.stack);
    process.exit(1);
  })
  .finally(async () => { await closeMongo().catch(() => {}); });
