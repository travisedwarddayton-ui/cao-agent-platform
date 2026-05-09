// End-to-end smoke test for the Winin deposit store.
//
// Exercises every exported function AND every documented error path, against
// a real MongoDB instance (docker-compose mongodb service). Wipes the
// winin_deposits collection at the start and end so it's safe to rerun.
//
// Usage: MONGO_URI=mongodb://cao:REDACTED_NEO4J_PASSWORD@localhost:27018/cao_platform?authSource=admin \
//        npx tsx scripts/smoke-winin.ts

import { strict as assert } from 'node:assert';
import dotenv from 'dotenv';
dotenv.config();

import { getDb, closeMongo, ensureIndexes } from '../src/db/mongo.js';
import {
  submitProposal,
  approveProposal,
  rejectProposal,
  recordExecution,
  listProposals,
  getProposal,
  summarizeDay,
  wininDepositsCol,
  computeMatch,
  WININ_DEPOSITS_COLLECTION,
  type WininProposalInput,
} from '../src/winin/store.js';

const log = (msg: string) => console.log(`[smoke] ${msg}`);

async function expectError(fn: () => Promise<any>, pattern: RegExp, label: string) {
  try {
    await fn();
    throw new Error(`[${label}] expected error matching ${pattern}, but call succeeded`);
  } catch (err: any) {
    if (!pattern.test(err.message)) {
      throw new Error(`[${label}] expected error matching ${pattern}, got: ${err.message}`);
    }
    log(`  ✓ rejected as expected: ${err.message}`);
  }
}

async function main() {
  log('connecting + ensuring indexes');
  const db = await getDb();
  await ensureIndexes();
  const col = await wininDepositsCol();

  log('wiping winin_deposits');
  await db.collection(WININ_DEPOSITS_COLLECTION).deleteMany({});

  const userId = 'smoke-test-user';

  // ── 1. Name matcher unit checks ────────────────────────────────────────────
  log('1. computeMatch()');
  assert.equal(
    computeMatch(
      { customerName: 'Yamil Moreli', phone: '7875551234', amount: 130, promoCode: null, isFirstDeposit: false, rawMessage: '' },
      { phone: '7875551234', customer: 'YAMIL MORELI', balance: 45, lookedUpAt: new Date() },
    ).overall, 'match', 'case-insensitive match');
  assert.equal(
    computeMatch(
      { customerName: 'Yamil Moreli Lopez', phone: '7875551234', amount: 130, promoCode: null, isFirstDeposit: false, rawMessage: '' },
      { phone: '7875551234', customer: 'Yamil Moreli',    balance: 45, lookedUpAt: new Date() },
    ).overall, 'match', 'middle-name tolerant match');
  assert.equal(
    computeMatch(
      { customerName: 'Yamil Moreli', phone: '7875551234', amount: 130, promoCode: null, isFirstDeposit: false, rawMessage: '' },
      { phone: '7875551234', customer: 'Juan Perez',    balance: 45, lookedUpAt: new Date() },
    ).overall, 'mismatch', 'different names mismatch');
  assert.equal(
    computeMatch(
      { customerName: 'Yamil Moreli', phone: '7875550000', amount: 130, promoCode: null, isFirstDeposit: false, rawMessage: '' },
      { phone: '7875550000', customer: null, balance: null, lookedUpAt: new Date() },
    ).overall, 'mismatch', 'phone-not-found is mismatch');
  log('  ✓ computeMatch covers match / token-subset / mismatch / not-found');

  // ── 2. Input validation ────────────────────────────────────────────────────
  log('2. submitProposal() input validation');
  await expectError(() => submitProposal({
    emailId: '', emailFrom: 'x@y', emailSubject: '', receivedAt: new Date(),
    extracted: { customerName: 'A', phone: '7875551234', amount: 10, promoCode: null, isFirstDeposit: false, rawMessage: '' },
    wallet:    { phone: '7875551234', customer: null, balance: null },
  } as WininProposalInput), /emailId is required/, 'empty emailId');

  await expectError(() => submitProposal({
    emailId: 'em-bad-phone', emailFrom: 'x@y', emailSubject: '', receivedAt: new Date(),
    extracted: { customerName: 'A', phone: '12', amount: 10, promoCode: null, isFirstDeposit: false, rawMessage: '' },
    wallet:    { phone: '12', customer: null, balance: null },
  } as WininProposalInput), /must be 7-15 digits/, 'short phone');

  await expectError(() => submitProposal({
    emailId: 'em-bad-amount', emailFrom: 'x@y', emailSubject: '', receivedAt: new Date(),
    extracted: { customerName: 'A', phone: '7875551234', amount: 0, promoCode: null, isFirstDeposit: false, rawMessage: '' },
    wallet:    { phone: '7875551234', customer: null, balance: null },
  } as WininProposalInput), /must be positive/, 'zero amount');

  await expectError(() => submitProposal({
    emailId: 'em-mismatch-phone', emailFrom: 'x@y', emailSubject: '', receivedAt: new Date(),
    extracted: { customerName: 'A', phone: '7875551234', amount: 10, promoCode: null, isFirstDeposit: false, rawMessage: '' },
    wallet:    { phone: '9999999999', customer: null, balance: null },
  } as WininProposalInput), /must match extracted.phone/, 'wallet phone ≠ extracted phone');

  await expectError(() => submitProposal({
    emailId: 'em-bad-date', emailFrom: 'x@y', emailSubject: '', receivedAt: 'not-a-date' as any,
    extracted: { customerName: 'A', phone: '7875551234', amount: 10, promoCode: null, isFirstDeposit: false, rawMessage: '' },
    wallet:    { phone: '7875551234', customer: null, balance: null },
  } as WininProposalInput), /Invalid date/, 'bad receivedAt');

  // ── 3. Happy path — 3 proposals exercise the autonomous-mode disposition ─
  // (per 2026-05-09 directive: match → auto-approve, mismatch → auto-reject,
  // no human-in-the-loop on the deposit path).
  log('3. submitProposal() autonomous disposition × 3');
  const now = new Date();
  const p1 = await submitProposal({
    emailId: 'em-0001', emailFrom: 'deposits@winpr', emailSubject: 'Deposit request #44812',
    receivedAt: now.toISOString(),
    extracted: { customerName: 'Yamil Moreli', phone: '7875551234', amount: 130, promoCode: null, isFirstDeposit: false, rawMessage: 'por favor acreditar a mi cuenta', source: 'ATH Movil', defaultReason: 'ATH Movil 4/22/2026 821am Dev' },
    wallet:    { phone: '7875551234', customer: 'Yamil Moreli', balance: 45 },
    evidenceScreenshots: ['verify_em-0001.png'],
  });
  assert.equal(p1.status, 'approved', 'matched row auto-approves');
  assert.equal(p1.match.overall, 'match');
  assert.equal(p1.approvedBy, 'auto', 'approvedBy=auto identifies bot in audit trail');
  assert.equal(p1.approvedAmount, 130, 'approvedAmount mirrors extracted.amount (no human override)');
  assert.equal(p1.approvedNote, 'ATH Movil 4/22/2026 821am Dev', 'approvedNote uses canonical Reason from worker');
  assert.ok(p1.approvedAt instanceof Date, 'approvedAt set on auto-approval');
  assert.equal(p1.extracted.amount, 130);
  assert.equal(p1.wallet.balance, 45);
  log(`  ✓ ${p1._id} auto-approved (approvedBy=auto, $130 match)`);

  const p2 = await submitProposal({
    emailId: 'em-0002', emailFrom: 'deposits@winpr', emailSubject: 'Deposit request #44813',
    receivedAt: now.toISOString(),
    extracted: { customerName: 'Ana Rivera', phone: '7875559999', amount: 200, promoCode: 'welcome250', isFirstDeposit: true, rawMessage: 'PRIMERA', source: 'ATH Movil', defaultReason: 'ATH Movil 5/9/2026 1230pm Dev' },
    wallet:    { phone: '7875559999', customer: 'Ana Rivera', balance: 0 },
  });
  assert.equal(p2.status, 'approved');
  assert.equal(p2.approvedBy, 'auto');
  assert.equal(p2.approvedAmount, 200);
  assert.equal(p2.extracted.promoCode, 'WELCOME250', 'promo code is uppercased on write');
  assert.equal(p2.extracted.isFirstDeposit, true);
  log(`  ✓ ${p2._id} auto-approved (first deposit, promo WELCOME250)`);

  const p3 = await submitProposal({
    emailId: 'em-0003', emailFrom: 'deposits@winpr', emailSubject: 'Deposit request #44814',
    receivedAt: now.toISOString(),
    extracted: { customerName: 'Carlos Unknown', phone: '7875550000', amount: 75.567, promoCode: null, isFirstDeposit: false, rawMessage: 'deposito regular', source: 'ATH Movil' },
    wallet:    { phone: '7875550000', customer: null, balance: null },
  });
  assert.equal(p3.status, 'rejected', 'mismatched row auto-rejects (phone not found)');
  assert.equal(p3.match.overall, 'mismatch');
  assert.equal(p3.match.phoneFound, false);
  assert.equal(p3.rejectedBy, 'auto', 'rejectedBy=auto identifies bot decision');
  assert.ok(p3.rejectionReason, 'rejectionReason populated for chat-agent inspection');
  assert.ok(p3.rejectedAt instanceof Date);
  assert.equal(p3.approvedBy, null, 'no approval fields on rejected row');
  assert.equal(p3.extracted.amount, 75.57, 'amount rounded to 2 decimals');
  log(`  ✓ ${p3._id} auto-rejected (${p3.rejectionReason}), amount rounded 75.567 → 75.57`);

  // ── 4. Idempotency + re-submit guard (autonomous mode) ──────────────────
  log('4. idempotent re-submit while approved updates in place');
  // In autonomous mode an already-approved (but not-yet-executed) row may
  // be re-ingested if the same email is fetched twice before the worker
  // drains the execute queue. The store accepts the re-submit and updates
  // the row; auto-approval is re-computed against the new match.
  const p1Updated = await submitProposal({
    emailId: 'em-0001', emailFrom: 'deposits@winpr', emailSubject: 'Deposit request #44812 (revised)',
    receivedAt: now.toISOString(),
    extracted: { customerName: 'Yamil Moreli', phone: '7875551234', amount: 150, promoCode: null, isFirstDeposit: false, rawMessage: 'actualizado', source: 'ATH Movil', defaultReason: 'ATH Movil 4/22/2026 821am Dev' },
    wallet:    { phone: '7875551234', customer: 'Yamil Moreli', balance: 45 },
  });
  assert.equal(p1Updated._id, p1._id, 'same _id');
  assert.equal(p1Updated.status, 'approved', 'still approved after re-submit');
  assert.equal(p1Updated.extracted.amount, 150, 'amount updated');
  assert.equal(p1Updated.approvedAmount, 150, 'approvedAmount tracks new extracted.amount');
  assert.equal(p1Updated.createdAt.getTime(), p1.createdAt.getTime(), 'createdAt preserved');
  assert.notEqual(p1Updated.updatedAt.getTime(), p1.updatedAt.getTime(), 'updatedAt changed');
  log('  ✓ approved row updated in place; approvedAmount tracks new value');

  // Restore amount for subsequent tests
  await submitProposal({
    emailId: 'em-0001', emailFrom: 'deposits@winpr', emailSubject: 'Deposit request #44812',
    receivedAt: now.toISOString(),
    extracted: { customerName: 'Yamil Moreli', phone: '7875551234', amount: 130, promoCode: null, isFirstDeposit: false, rawMessage: 'por favor acreditar', source: 'ATH Movil', defaultReason: 'ATH Movil 4/22/2026 821am Dev' },
    wallet:    { phone: '7875551234', customer: 'Yamil Moreli', balance: 45 },
  });

  // ── 5. List + filter + summary ─────────────────────────────────────────────
  log('5. listProposals() filters');
  const pending  = await listProposals({ status: 'pending'  });
  const approved = await listProposals({ status: 'approved' });
  const rejected = await listProposals({ status: 'rejected' });
  assert.equal(pending.length,  0, 'autonomous mode: no rows linger in pending');
  assert.equal(approved.length, 2, 'em-0001 + em-0002 auto-approved');
  assert.equal(rejected.length, 1, 'em-0003 auto-rejected (phone not found)');
  const byPhone = await listProposals({ phone: '7875551234' });
  assert.equal(byPhone.length, 1); assert.equal(byPhone[0].extracted.phone, '7875551234');
  const byMin = await listProposals({ minAmount: 100 });
  assert.equal(byMin.length, 2, 'only rows ≥ $100 (130 + 200)');
  log('  ✓ pending=0 approved=2 rejected=1; phone / minAmount filters work');

  log('6. summarizeDay() aggregation');
  const summary = await summarizeDay();
  assert.equal(summary.total, 3);
  assert.equal(summary.byStatus.pending,  0, 'no rows in pending');
  assert.equal(summary.byStatus.approved, 2, 'two auto-approved');
  assert.equal(summary.byStatus.rejected, 1, 'one auto-rejected');
  // Matched: em-0001, em-0002 (2/3); mismatch: em-0003 (1/3) — match verdict
  // is independent of disposition; auto-rejected rows still counted in mismatchRate.
  assert.equal(summary.matchRate, 66.7);
  assert.equal(summary.mismatchRate, 33.3);
  assert.equal(summary.phoneNotFoundRate, 33.3);
  // totalAmount counts approved+executed (excludes rejected+failed) → 130+200=330.00
  assert.equal(summary.totalAmount, 330.00, 'rejected row is excluded from totalAmount');
  log(`  ✓ summary: total=${summary.total} matchRate=${summary.matchRate}% totalAmount=$${summary.totalAmount}`);

  // ── 7. Auto-approved row → record execution (happy) ─────────────────────
  log('7. record execution on auto-approved row');
  // No approveProposal call — em-0001 is already approved by autonomous mode.
  // The worker picks it straight off the approved queue and runs deposit().
  const p1Executed = await recordExecution(p1._id, {
    txId: 'tx-smoke-0001', balanceBefore: 45, balanceAfter: 175,
    voucherApplied: null, evidenceScreenshot: 'exec_em-0001.png', error: null,
  });
  assert.equal(p1Executed.status, 'executed');
  assert.equal(p1Executed.execution!.txId, 'tx-smoke-0001');
  assert.equal(p1Executed.execution!.balanceAfter, 175);
  assert.equal(p1Executed.execution!.error, null);
  log(`  ✓ ${p1._id}: approved (auto) → executed ($45 → $175)`);

  log('8. record execution with error → failed');
  const p2Failed = await recordExecution(p2._id, {
    txId: 'tx-smoke-0002', balanceBefore: 0, balanceAfter: null,
    voucherApplied: null, evidenceScreenshot: null, error: 'IWCS returned 500 during adjust-balance POST',
  });
  assert.equal(p2Failed.status, 'failed', 'non-null error → status=failed');
  assert.equal(p2Failed.execution!.error, 'IWCS returned 500 during adjust-balance POST');
  log(`  ✓ ${p2._id}: approved (auto) → failed (error recorded)`);

  // ── 9. Illegal state transitions ───────────────────────────────────────────
  log('9. illegal state transitions reject');
  await expectError(() => approveProposal(p1._id, userId),
    /cannot be approved|status is "executed"/, 'approve on executed');
  await expectError(() => recordExecution(p1._id, { txId: 'tx-dup', balanceBefore: 0, balanceAfter: 0, voucherApplied: null, evidenceScreenshot: null, error: null }),
    /cannot record execution|status is "executed"/, 'record-execution twice');
  await expectError(() => approveProposal('winin-nonexistent', userId),
    /not found/, 'approve missing id');
  await expectError(() => submitProposal({
    emailId: 'em-0001', emailFrom: 'x', emailSubject: '', receivedAt: now.toISOString(),
    extracted: { customerName: 'Y', phone: '7875551234', amount: 10, promoCode: null, isFirstDeposit: false, rawMessage: '' },
    wallet:    { phone: '7875551234', customer: 'Y', balance: 0 },
  } as WininProposalInput), /already in status "executed"/, 'resubmit on executed row is blocked');

  // ── 10. Auto-rejected row: verify state, refuse re-actions ──────────────
  // em-0003 was auto-rejected at submit time (mismatch). Verify the
  // rejection is durable: cannot be approved, cannot be re-submitted.
  log('10. auto-rejected row is terminal');
  const p3Post = await getProposal(p3._id);
  assert.equal(p3Post!.status, 'rejected');
  assert.equal(p3Post!.rejectedBy, 'auto', 'audit trail identifies bot decision');
  assert.ok(p3Post!.rejectionReason, 'rejection reason populated');
  await expectError(() => approveProposal(p3._id, userId),
    /cannot be approved|status is "rejected"/, 'approve on rejected');
  await expectError(() => submitProposal({
    emailId: 'em-0003', emailFrom: 'x', emailSubject: '', receivedAt: now.toISOString(),
    extracted: { customerName: 'Carlos Unknown', phone: '7875550000', amount: 75.57, promoCode: null, isFirstDeposit: false, rawMessage: 'retry attempt' },
    wallet:    { phone: '7875550000', customer: null, balance: null },
  } as WininProposalInput), /already in status "rejected"/, 'resubmit on auto-rejected row is blocked');
  log(`  ✓ ${p3._id}: rejected (auto) is terminal — no re-action possible`);

  // ── 11. Final summary reflects all transitions ─────────────────────────────
  log('11. final summary');
  const final = await summarizeDay();
  assert.equal(final.byStatus.pending,   0);
  assert.equal(final.byStatus.approved,  0);
  assert.equal(final.byStatus.executed,  1);
  assert.equal(final.byStatus.failed,    1);
  assert.equal(final.byStatus.rejected,  1);
  // totalAmount excludes rejected+failed → only em-0001 (130) remains
  assert.equal(final.totalAmount, 130);
  log(`  ✓ ${JSON.stringify(final.byStatus)}, totalAmount=$${final.totalAmount}`);

  // ── Cleanup ────────────────────────────────────────────────────────────────
  log('cleanup: wiping smoke rows');
  await col.deleteMany({ _id: { $in: [p1._id, p2._id, p3._id] } as any });

  await closeMongo();
  log('ALL 11 CHECKS PASSED ✓');
}

main().catch(err => {
  console.error('[smoke] FAILED:', err);
  process.exit(1);
});
