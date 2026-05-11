// Inspect what's actually in the per-bakery cash collections to see why
// Toast PAID_OUT fallback returned 0.

import 'dotenv/config';
import { getDb } from '../src/db/mongo.js';
import { RESTAURANTS } from '../src/toast/client.js';
import { cashCollectionName } from '../src/bakery/cash_store.js';

(async () => {
  const db = await getDb();
  const window = { from: '20260415', to: '20260509' };

  console.log('\n📊 Cash event types per location (window ' + window.from + '..' + window.to + ')');
  console.log('─'.repeat(95));
  const allTypes = new Map<string, number>();
  for (const loc of Object.keys(RESTAURANTS)) {
    const col = db.collection(cashCollectionName(loc));
    const total = await col.countDocuments({ businessDate: { $gte: window.from, $lte: window.to } });
    const byType = await col.aggregate<{ _id: string; n: number; sum: number }>([
      { $match: { businessDate: { $gte: window.from, $lte: window.to } } },
      { $group: { _id: '$type', n: { $sum: 1 }, sum: { $sum: '$amount' } } },
      { $sort: { n: -1 } },
    ]).toArray();
    if (total === 0) {
      console.log(`  ${loc.padEnd(16)} (no entries)`);
      continue;
    }
    const summary = byType.map(t => `${t._id}:${t.n}`).join(' ');
    console.log(`  ${loc.padEnd(16)} ${total.toString().padStart(4)} entries  ${summary}`);
    for (const t of byType) {
      allTypes.set(t._id, (allTypes.get(t._id) ?? 0) + t.n);
    }
  }

  console.log('\n📊 Chain-wide event-type totals:');
  for (const [type, n] of [...allTypes.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`   ${type.padEnd(24)} ${n}`);
  }

  // Sample raw documents to confirm shape
  console.log('\n📋 Sample cash entries from Bird Road:');
  const sample = await db.collection(cashCollectionName('Bird Road'))
    .find({ businessDate: { $gte: '20260501' } })
    .sort({ date: -1 })
    .limit(5)
    .toArray();
  for (const s of sample) {
    console.log('  ', JSON.stringify({ businessDate: s.businessDate, type: s.type, amount: s.amount, reasonName: s.reasonName, noSale: s.noSale }));
  }

  process.exit(0);
})().catch(e => { console.error(e?.stack || e?.message); process.exit(1); });
