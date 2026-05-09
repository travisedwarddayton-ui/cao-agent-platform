import { query, closeDriver } from '../src/graph/driver.js';

(async () => {
  const rows = await query<any>(`
    MATCH (o:ToastOrder)
    RETURN DISTINCT o.locationName AS name, count(o) AS n
    ORDER BY n DESC LIMIT 25
  `, {});
  console.log('all distinct ToastOrder locationName values:');
  for (const r of rows) console.log(`  ${r.name}: ${r.n}`);
  await closeDriver();
})().catch(e => { console.error(e); process.exit(1); });
