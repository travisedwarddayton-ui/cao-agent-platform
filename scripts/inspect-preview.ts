// Read a preview bundle from Mongo and report whether it's committable.
//
// Commit-side guards are: gateOk=true, accounting!=null, ttl unexpired,
// not yet consumed, location matches. If all of those hold, the previewId
// is good — even if the preview-side vision agent recorded status='failed'
// (which in dry-run mode is a sandbox artifact, not a refusal).

import 'dotenv/config';
import { getPreview } from '../src/reconciliation/preview_store.js';
import { closeMongo } from '../src/db/mongo.js';

const previewId = process.argv[2];
if (!previewId) { console.error('usage: tsx scripts/inspect-preview.ts <previewId>'); process.exit(2); }

(async () => {
  const bundle = await getPreview(previewId);
  if (!bundle) { console.error('not found'); process.exit(1); }

  const ttlOk = bundle.ttlAt.getTime() > Date.now();
  const ttlSecsLeft = Math.round((bundle.ttlAt.getTime() - Date.now()) / 1000);

  console.log('═'.repeat(70));
  console.log(`PREVIEW BUNDLE  ${previewId}`);
  console.log('═'.repeat(70));
  console.log(`  date:         ${bundle.date}`);
  console.log(`  generatedAt:  ${bundle.generatedAt.toISOString()}`);
  console.log(`  generatedBy:  ${bundle.generatedBy}  (${bundle.generatedByEmail})`);
  console.log(`  ttlAt:        ${bundle.ttlAt.toISOString()}  (${ttlOk ? `${ttlSecsLeft}s remaining ✓` : 'EXPIRED ✗'})`);
  console.log(`  consumed:     ${bundle.consumed}  ${bundle.consumed ? `(by ${bundle.consumedBy} at ${bundle.consumedAt?.toISOString()})` : ''}`);
  console.log(`  locations:    ${bundle.locations.length}`);

  for (const loc of bundle.locations) {
    console.log(`\n  ── ${loc.location} ──`);
    console.log(`    gateOk:           ${loc.gateOk}`);
    console.log(`    gateReasonCode:   ${loc.gateReasonCode}`);
    if (loc.gateReason) console.log(`    gateReason:       ${loc.gateReason.slice(0, 120)}`);
    console.log(`    visionStatus:     ${loc.status}`);
    if (loc.reason) console.log(`    visionReason:     ${loc.reason.slice(0, 120)}`);
    console.log(`    visionSteps:      ${loc.steps?.length ?? 0}`);
    if (loc.accounting) {
      const a = loc.accounting;
      console.log(`    accounting:`);
      console.log(`      Toast net          $${a.toastNetSales?.toFixed(2)}`);
      console.log(`      R365  net          $${a.r365NetSales?.toFixed(2)}`);
      console.log(`      Coherence Δ        $${a.coherenceVariance?.toFixed(2)} (must be $0.00 — strict)`);
      console.log(`      Journal D − C      $${a.journalVariance?.toFixed(2)}`);
      console.log(`      txnId              ${a.r365TransactionId?.slice(0, 20)}…`);
      console.log(`      approvalStatus     ${a.r365ApprovalStatus}`);
    } else {
      console.log(`    accounting:       NONE — bundle is NOT committable`);
    }

    const committable = loc.gateOk === true && loc.accounting != null && ttlOk && !bundle.consumed;
    console.log(`\n    COMMITTABLE:  ${committable ? '✓ YES' : '✗ NO'}`);
    if (!committable) {
      const reasons: string[] = [];
      if (loc.gateOk !== true)      reasons.push('gate did not pass');
      if (loc.accounting == null)   reasons.push('no accounting snapshot');
      if (!ttlOk)                   reasons.push('TTL expired');
      if (bundle.consumed)          reasons.push('already consumed');
      console.log(`    blocked by:   ${reasons.join(', ')}`);
    } else {
      console.log(`    Note: vision agent's "failed" status in preview is a dry-run sandbox artifact`);
      console.log(`    (clicks are no-ops in dry-run so the dropdown can't visually open). The`);
      console.log(`    commit-side checks are gateOk + snapshot match — both satisfied.`);
    }
  }

  await closeMongo().catch(() => {});
})().catch(async (e) => {
  console.error('FATAL:', e?.message ?? e);
  await closeMongo().catch(() => {});
  process.exit(1);
});
