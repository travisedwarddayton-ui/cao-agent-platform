// Read the post-commit state of Bird Road 2026-05-07 from the cached
// per-bakery Mongo collection. The collection is populated by a separate
// R365 scrape job, so it may lag the live grid by minutes — but it's
// the cleanest read-only view we have without re-scraping R365.
import { getDb, closeMongo } from '../src/db/mongo.js';

(async () => {
  const db  = await getDb();
  const row = await db.collection('bakery_bird_road_r365').findOne({ date: '2026-05-07' });
  if (!row) {
    console.log('no row found for Bird Road 2026-05-07');
  } else {
    for (const k of ['name', 'status', 'netSales', 'totalDeposit', 'overShort',
                     'approvedBy', 'approvedOn', 'modifiedOn', 'updatedAt']) {
      console.log(`${k.padEnd(15)} ${JSON.stringify(row[k])}`);
    }
  }
  await closeMongo();
})().catch(e => { console.error(e); process.exit(1); });
