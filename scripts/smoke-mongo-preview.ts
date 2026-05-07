// Smoke-test Mongo + the preview store. Confirms:
//   1. MONGO_URI resolves (default points at localhost:27018 for dev)
//   2. We can connect, write a fake preview bundle, read it back, consume it
//   3. The TTL/consume flow works as the commit path expects
// No R365, no Toast — purely an integrity check on the persistence layer.

import 'dotenv/config';
import { getDb, closeMongo } from '../src/db/mongo.js';
import {
  createPreview,
  getPreview,
  consumePreview,
  ensurePreviewBundlesIndexes,
} from '../src/reconciliation/preview_store.js';

(async () => {
  const db = await getDb();
  console.log(`[smoke] connected to ${db.databaseName}`);
  const cols = await db.listCollections().toArray();
  console.log(`[smoke] existing collections: ${cols.map(c => c.name).join(', ') || '(none)'}`);

  await ensurePreviewBundlesIndexes();
  console.log('[smoke] indexes ensured');

  const previewId = await createPreview({
    date:             '2026-05-04',
    generatedBy:      'smoke-test',
    generatedByName:  'Smoke Test',
    generatedByEmail: 'smoke@test.local',
    ttlMinutes:       1,
    locations: [{
      location:        'Islamorada',
      formUrl:         'https://example/test',
      gateOk:          true,
      gateReasonCode:  'pass',
      accounting: {
        r365NetSales:           2389.20,
        r365Deposit:            0,
        r365ApprovalStatus:     'Unapproved',
        r365TransactionId:      'fake-txn',
        r365ValidationMessage:  null,
        journalDebit:           2794.29,
        journalCredit:          2794.29,
        journalVariance:        0,
        toastNetSales:          2389.20,
        toastFullDayCashPay:    0,
        toastNonCashPayments:   0,
        toastTax:               168.54,
        toastEntryAdjustments:  0,
        nonCashNet:             0,
        fullDayDeposit:         0,
        netVarianceR365vsToast: 0,
        coherenceVariance:      0,
      },
    }],
  });
  console.log(`[smoke] created previewId ${previewId}`);

  const got = await getPreview(previewId);
  if (!got) { console.error('FAIL: bundle not found after save'); process.exit(1); }
  if (got.locations[0].accounting?.toastNetSales !== 2389.20) {
    console.error('FAIL: round-tripped data mismatch');
    process.exit(1);
  }
  console.log('[smoke] round-trip OK');

  const consumed1 = await consumePreview(previewId, 'smoke-user');
  const consumed2 = await consumePreview(previewId, 'smoke-user'); // double-consume must fail
  if (!consumed1)  { console.error('FAIL: first consume returned false'); process.exit(1); }
  if (consumed2)   { console.error('FAIL: double-consume succeeded — atomicity broken'); process.exit(1); }
  console.log('[smoke] atomic consume OK (first=true, second=false)');

  // Cleanup
  const col = db.collection('dss_preview_bundles');
  await col.deleteOne({ _id: previewId } as any);
  console.log('[smoke] cleaned up test bundle');

  await closeMongo();
  console.log('\n✓ Mongo + preview store healthy. Ready to run mode=preview.');
})().catch(async (e) => {
  console.error('FATAL:', e?.message ?? e);
  await closeMongo().catch(() => {});
  process.exit(1);
});
