// Repair backfill — every existing per-bakery cash entry was stored with
// businessDate = "undefined" because the original ingester relied on a
// field Toast's API doesn't echo back. We can recover businessDate from
// the `date` field (wall-clock timestamp) for 99%+ of entries with no
// API round-trip required.

import 'dotenv/config';
import { getDb } from '../src/db/mongo.js';
import { RESTAURANTS } from '../src/toast/client.js';
import { cashCollectionName } from '../src/bakery/cash_store.js';

(async () => {
  const db = await getDb();
  let totalRepaired = 0;
  let totalSkipped  = 0;

  for (const loc of Object.keys(RESTAURANTS)) {
    const col = db.collection(cashCollectionName(loc));
    const broken = await col.find({ businessDate: 'undefined' }).toArray();
    if (broken.length === 0) {
      console.log(`  ${loc.padEnd(16)} (no broken entries)`);
      continue;
    }

    let repaired = 0, skipped = 0;
    const ops: any[] = [];
    for (const doc of broken) {
      if (!doc.date) { skipped += 1; continue; }
      const d = new Date(doc.date as any);
      if (isNaN(d.getTime())) { skipped += 1; continue; }
      // Toast businessDate uses local end-of-day cutoff; for daytime cash
      // events this matches the ISO date exactly. Late-night / next-morning
      // edge cases (cutoff is typically 4am next day) are rare for cash
      // entries since they only occur during open hours. Use the calendar
      // date — a re-ingest from Toast API can fix any remaining off-by-one.
      const yyyy = d.getUTCFullYear();
      const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
      const dd = String(d.getUTCDate()).padStart(2, '0');
      const businessDate = `${yyyy}${mm}${dd}`;
      ops.push({ updateOne: {
        filter: { _id: doc._id },
        update: { $set: { businessDate } },
      } });
      repaired += 1;
    }
    if (ops.length > 0) {
      await col.bulkWrite(ops, { ordered: false });
    }
    totalRepaired += repaired;
    totalSkipped  += skipped;
    console.log(`  ${loc.padEnd(16)} ${repaired.toString().padStart(5)} repaired · ${skipped.toString().padStart(3)} skipped (no date field)`);
  }

  console.log(`\n  Total repaired: ${totalRepaired}`);
  console.log(`  Total skipped:  ${totalSkipped}`);
  process.exit(0);
})().catch(e => { console.error(e?.stack || e?.message); process.exit(1); });
