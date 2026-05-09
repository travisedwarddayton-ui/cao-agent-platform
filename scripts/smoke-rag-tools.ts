// Verify the upgraded RAG tools (searchR365 + searchOrders) return chart-grade
// results: enough rows + correct field shape, with and without date/location
// filters. No agent invoked — just the underlying retrieval.
import 'dotenv/config';
import { searchR365 }     from '../src/r365/embeddings.js';
import { searchOrders }   from '../src/toast/embeddings.js';
import { closeDriver }    from '../src/graph/driver.js';
import { closeMongo }     from '../src/db/mongo.js';

async function probe<T>(label: string, fn: () => Promise<T[]>): Promise<void> {
  const t0 = Date.now();
  const rows = await fn();
  const ms   = Date.now() - t0;
  const sample = rows[0] ?? null;
  console.log(`  ${label.padEnd(60)} ${String(ms).padStart(5)}ms  ${rows.length} rows`);
  if (sample) console.log(`    sample: ${JSON.stringify(sample).slice(0, 220)}`);
}

(async () => {
  console.log('─── searchR365 (Finance / Labor) ───');
  await probe('pure vector, default topK',
    () => searchR365('locations with negative over short'));
  await probe('vector + 7-day filter, topK 200 (chart-grade)',
    () => searchR365('over short by location', {
      dateFrom: '2026-05-01', dateTo: '2026-05-08', topK: 200,
    }));
  await probe('vector + location filter (single-store deep)',
    () => searchR365('cash shortage', { location: 'Quail Roost', topK: 100 }));

  console.log('\n─── searchOrders (Sales / Menu) ───');
  await probe('pure vector, default topK',
    () => searchOrders('busy Saturday mornings'));
  await probe('vector + 7-day filter, topK 200 (chart-grade)',
    () => searchOrders('chain-wide revenue all locations', {
      dateFrom: 20260501, dateTo: 20260508, topK: 200,
    }));
  await probe('vector + location filter',
    () => searchOrders('high tip dine-in', { location: 'Islamorada', topK: 100 }));
})()
  .catch(e => { console.error(e); process.exitCode = 1; })
  .finally(async () => {
    await closeMongo().catch(() => {});
    await closeDriver().catch(() => {});
  });
