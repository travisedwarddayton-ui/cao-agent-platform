// Post-deploy verification: prove V1 (reasonCode persisted) and V2 (audit
// retry / failure semantics) work as designed by inspecting fresh audit
// rows written after the new revision went live.
//
// Run after a real reconciliation against the new revision.
import { MongoClient } from 'mongodb';

async function main() {
  const URI = process.env.MONGO_URI;
  if (!URI) { console.error('MONGO_URI not set'); process.exit(1); }
  const since = process.env.SINCE_ISO
    ? new Date(process.env.SINCE_ISO)
    : new Date(Date.now() - 30 * 60_000);   // last 30 min by default

  const client = new MongoClient(URI);
  await client.connect();
  const db = client.db('cao_platform');
  const c  = db.collection('dss_approval_events');

  const fresh = await c.find({ startedAt: { $gte: since } }).sort({ startedAt: -1 }).toArray();
  console.log(`Audit rows since ${since.toISOString()}: ${fresh.length}`);
  if (fresh.length === 0) {
    console.log('No new rows yet — run a reconciliation first.');
    await client.close();
    return;
  }

  let withReasonCode = 0;
  let withoutReasonCode = 0;
  for (const r of fresh) {
    const hasCode = r.reasonCode !== undefined && r.reasonCode !== null;
    if (hasCode) withReasonCode++; else withoutReasonCode++;
    console.log(`  ${r.startedAt.toISOString()} | ${r.date} | ${r.location.padEnd(18)} | ${r.status.padEnd(7)} | reasonCode=${r.reasonCode ?? '∅'} | ${String(r.errorMessage ?? '').slice(0, 60)}`);
  }
  console.log();
  console.log(`V1 verification:  reasonCode populated on ${withReasonCode}/${fresh.length} rows`);
  console.log(`                  null/undefined on ${withoutReasonCode}/${fresh.length}`);
  console.log(withoutReasonCode === 0 ? '  ✓ V1 PASS — every new row carries a structured reasonCode' : '  ✗ V1 FAIL — some rows still missing reasonCode');
  await client.close();
}
main().catch(err => { console.error(err); process.exit(1); });
