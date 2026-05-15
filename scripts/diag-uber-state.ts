import { MongoClient } from 'mongodb';

async function main() {
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('MONGO_URI not set');
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db();

  console.log('DB name:', db.databaseName);

  const audit = db.collection('uber_csv_ingest_audit');
  const auditCount = await audit.countDocuments({});
  console.log('uber_csv_ingest_audit total rows:', auditCount);
  const auditDocs = await audit.find({}).sort({ lastSeenAt: -1 }).limit(5).toArray();
  for (const d of auditDocs) {
    console.log('  AUDIT', d._id.slice(0, 16), d.firstOutcome, 'attempts=', d.attemptCount, 'firstSeenAt=', d.firstSeenAt.toISOString());
    if (d.firstResult) {
      console.log('    runId:', d.firstResult.runId);
      console.log('    ordersInFile:', d.firstResult.ordersInFile);
      console.log('    ledgerRowsUpserted:', d.firstResult.ledgerRowsUpserted);
      console.log('    previewsSaved:', d.firstResult.previewsSaved);
      console.log('    shopNamesDiscovered (first 5):', (d.firstResult.shopNamesDiscovered || []).slice(0, 5));
      console.log('    shopNamesAutoMapped:', d.firstResult.shopNamesAutoMapped);
    }
  }

  const ledger = db.collection('uber_ledger');
  const ledgerCount = await ledger.countDocuments({});
  console.log('uber_ledger total rows:', ledgerCount);
  const ledgerDocs = await ledger.find({}).sort({ updatedAt: -1 }).limit(5).toArray();
  for (const d of ledgerDocs) {
    console.log('  LEDGER', d.locationCode, d.payPeriodStart, '→', d.state);
  }

  const mapping = db.collection('cao_store_mapping');
  const mappingCount = await mapping.countDocuments({});
  console.log('cao_store_mapping total rows:', mappingCount);
  const mappingDocs = await mapping.find({}).limit(5).toArray();
  for (const d of mappingDocs) {
    console.log('  MAPPING', d.locationCode, '→ uemStoreId=', d.uemStoreId, 'uemStoreName=', d.uemStoreName);
  }

  await client.close();
}
main().catch(e => { console.error(e); process.exit(1); });
