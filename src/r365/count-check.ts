// One-off diagnostic: count MongoDB r365_rows vs Neo4j R365DaySummary nodes
import { getDb } from '../db/mongo.js';
import { query } from '../graph/driver.js';
import dotenv from 'dotenv';
dotenv.config({ override: true });

async function main() {
  const db = await getDb();
  const mongoCount = await db.collection('r365_rows').countDocuments();
  console.log('MongoDB r365_rows:            ', mongoCount);

  const [total]    = await query<{ c: number }>('MATCH (n:R365DaySummary) RETURN count(n) AS c', {});
  const [embedded] = await query<{ c: number }>('MATCH (n:R365DaySummary) WHERE n.embedding IS NOT NULL RETURN count(n) AS c', {});
  console.log('Neo4j R365DaySummary nodes:   ', total.c);
  console.log('Neo4j nodes WITH embedding:   ', embedded.c);
  console.log('Gap (mongo − neo4j embedded): ', mongoCount - Number(embedded.c));
  process.exit(0);
}
main().catch(e => { console.error(e.message); process.exit(1); });
