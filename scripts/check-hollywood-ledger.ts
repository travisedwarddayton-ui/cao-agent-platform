import { MongoClient } from 'mongodb';
const uri = process.env.MONGO_URI || 'REDACTED_MONGODB_URL';
(async () => {
  const c = new MongoClient(uri);
  await c.connect();
  const db = c.db('cao');
  const ledger = await db.collection('uber_reconciliation_ledger').findOne({ locationCode: '01 - Hollywood', payPeriodStart: '2026-05-11' });
  console.log('LEDGER:', JSON.stringify(ledger, null, 2));
  const recentEvents = await db.collection('uber_reconciliation_events')
    .find({ locationCode: '01 - Hollywood', payPeriodStart: '2026-05-11' })
    .sort({ ts: -1 })
    .limit(25)
    .toArray();
  console.log('\nRECENT EVENTS:');
  for (const e of recentEvents) console.log(JSON.stringify({ ts: e.ts, runId: e.runId, kind: e.kind, message: e.message, status: e.status, level: e.level }));
  await c.close();
})().catch(e => { console.error(e); process.exit(1); });
