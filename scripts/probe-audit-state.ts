// One-off operator probe: measure recent reconciliation audit health.
// Counts orphans (pending too long), success/fail ratios, recent reason codes.
import { MongoClient } from 'mongodb';

async function main() {
  const URI = process.env.MONGO_URI;
  if (!URI) { console.error('MONGO_URI not set'); process.exit(1); }
  const client = new MongoClient(URI);
  await client.connect();
  const db = client.db('cao_platform');

  const cols = await db.listCollections().toArray();
  const candidates = cols.map(c => c.name).filter(n =>
    /reconcil|audit|approval|commit/i.test(n)
  );
  console.log('candidates:', candidates.join(', '));

  for (const name of candidates) {
    const c = db.collection(name);
    const total = await c.countDocuments();
    if (total === 0) continue;
    console.log(`\n=== ${name}  (${total} docs) ===`);

    // by status
    try {
      const byStatus = await c.aggregate([
        { $group: { _id: '$status', n: { $sum: 1 } } },
        { $sort: { n: -1 } },
      ]).toArray();
      if (byStatus.length) console.log('  by status:', byStatus.map(r => `${r._id}=${r.n}`).join(' '));
    } catch {}

    // orphans: pending older than 1h
    try {
      const oneHourAgo = new Date(Date.now() - 3600_000);
      const orphans = await c.countDocuments({
        status: 'pending',
        $or: [
          { startedAt:  { $lt: oneHourAgo } },
          { createdAt:  { $lt: oneHourAgo } },
        ],
      });
      console.log('  orphans (pending > 1h):', orphans);
      if (orphans > 0) {
        const sample = await c.find({ status: 'pending' }, { sort: { _id: -1 }, limit: 5 }).toArray();
        for (const r of sample) {
          console.log('    orphan:', JSON.stringify({
            _id: String(r._id).slice(-8),
            date: r.date, location: r.location,
            startedAt: r.startedAt, createdAt: r.createdAt,
          }));
        }
      }
    } catch {}

    // recent failures
    try {
      const failures = await c.find(
        { status: 'failed' },
        { sort: { _id: -1 }, limit: 10, projection: { date: 1, location: 1, reasonCode: 1, errorMessage: 1, completedAt: 1 } }
      ).toArray();
      if (failures.length) {
        console.log('  last 10 failures:');
        for (const f of failures) {
          console.log('   ', f.date, '|', f.location, '|', f.reasonCode, '|', String(f.errorMessage ?? '').slice(0, 80));
        }
      }
    } catch {}

    // recent saves
    try {
      const saves = await c.find(
        { status: 'saved' },
        { sort: { _id: -1 }, limit: 5, projection: { date: 1, location: 1, completedAt: 1, depositAmount: 1 } }
      ).toArray();
      if (saves.length) {
        console.log('  last 5 saves:');
        for (const s of saves) {
          console.log('   ', s.date, '|', s.location, '| $' + s.depositAmount, '| completed', s.completedAt);
        }
      }
    } catch {}
  }

  await client.close();
}

main().catch(err => { console.error(err); process.exit(1); });
