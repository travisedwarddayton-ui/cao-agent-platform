// One-off: print exact location/date keys from both sides of the join so
// we can see why the smoke-engine "matched" set has zero overlap with the
// per-bakery "In Progress" set.
import { getDb, closeMongo }    from '../src/db/mongo.js';
import { runReconciliation }     from '../src/reconciliation/engine.js';
import { closeDriver }           from '../src/graph/driver.js';

async function main() {
  const summary = await runReconciliation(14);
  const matched = summary.records.filter(r => r.status === 'matched');
  console.log('Engine matched keys (sample):');
  for (const r of matched.slice(0, 5)) console.log(`  "${r.location}|${r.date}"`);

  const db = await getDb();
  const colls = await db.listCollections({ name: { $regex: /^bakery_.*_r365$/ } }).toArray();
  console.log('\nMongo In-Progress sample (first row from each of first 3 colls):');
  for (const c of colls.slice(0, 3)) {
    const row = await db.collection(c.name).findOne({ status: { $regex: /progress/i } });
    if (!row) continue;
    console.log(`  coll=${c.name}`);
    console.log(`    date=${JSON.stringify(row.date)} (${typeof row.date})`);
    console.log(`    location=${JSON.stringify(row.location)}`);
    console.log(`    name=${JSON.stringify(row.name)}`);
    console.log(`    status=${JSON.stringify(row.status)}`);
    console.log(`    netSales=${row.netSales} totalDeposit=${row.totalDeposit} overShort=${row.overShort}`);
  }
}
main()
  .catch(err => { console.error(err); process.exit(1); })
  .finally(async () => { await closeMongo().catch(() => {}); await closeDriver().catch(() => {}); });
