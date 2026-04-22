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

  // ── 3. Happy path — 3 proposals mirroring the POC sample emails ────────────
  log('3. submitProposal() happy path × 3');
  const now = new Date();
  const p1 = await submitProposal({
    emailId: 'em-0001', emailFrom: 'deposits@winpr', emailSubject: 'Deposit request #44812',
    receivedAt: now.toISOString(),
    extracted: { customerName: 'Yamil Moreli', phone: '7875551234', amount: 130, promoCode: null, isFirstDeposit: false, rawMessage: 'por favor acreditar a mi cuenta' },
    wallet:    { phone: '7875551234', customer: 'Yamil Moreli', balance: 45 },
    evidenceScreenshots: ['verify_em-0001.png'],
  });
  assert.equal(p1.status, 'pending');
  assert.equal(p1.match.overall, 'match');
  assert.equal(p1.extracted.amount, 130);
  assert.equal(p1.wallet.balance, 45);
  log(`  ✓ ${p1._id} pending/match`);

  const p2 = await submitProposal({
    emailId: 'em-0002', emailFrom: 'deposits@winpr', emailSubject: 'Deposit request #44813',
    receivedAt: now.toISOString(),
    extracted: { customerName: 'Ana Rivera', phone: '7875559999', amount: 200, promoCode: 'welcome250', isFirstDeposit: true, rawMessage: 'PRIMERA' },
    wallet:    { phone: '7875559999', customer: 'Ana Rivera', balance: 0 },
  });
  assert.equal(p2.status, 'pending');
  assert.equal(p2.match.overall, 'match');
  assert.equal(p2.extracted.promoCode, 'WELCOME250', 'promo code is uppercased on write');
  assert.equal(p2.extracted.isFirstDeposit, true);
  log(`  ✓ ${p2._id} pending/match (first deposit, promo WELCOME250)`);

  const p3 = await submitProposal({
    emailId: 'em-0003', emailFrom: 'deposits@winpr', emailSubject: 'Deposit request #44814',
    receivedAt: now.toISOString(),
    extracted: { customerName: 'Carlos Unknown', phone: '7875550000', amount: 75.567, promoCode: null, isFirstDeposit: false, rawMessage: 'deposito regular' },
    wallet:    { phone: '7875550000', customer: null, balance: null },
  });
  assert.equal(p3.status, 'pending');
  assert.equal(p3.match.overall, 'mismatch');
  assert.equal(p3.match.phoneFound, false);
  assert.equal(p3.extracted.amount, 75.57, 'amount rounded to 2 decimals');
  log(`  ✓ ${p3._id} pending/mismatch (phone not found), amount rounded 75.567 → 75.57`);

  // ── 4. Idempotency + re-submit guard ───────────────────────────────────────
  log('4. idempotent re-submit while pending updates in place');
  const p1Updated = await submitProposal({
    emailId: 'em-0001', emailFrom: 'deposits@winpr', emailSubject: 'Deposit request #44812 (revised)',
    receivedAt: now.toISOString(),
    extracted: { customerName: 'Yamil Moreli', phone: '7875551234', amount: 150, promoCode: null, isFirstDeposit: false, rawMessage: 'actualizado' },
    wallet:    { phone: '7875551234', customer: 'Yamil Moreli', balance: 45 },
  });
  assert.equal(p1Updated._id, p1._id, 'same _id');
  assert.equal(p1Updated.extracted.amount, 150, 'amount updated');
  assert.equal(p1Updated.createdAt.getTime(), p1.createdAt.getTime(), 'createdAt preserved');
  assert.notEqual(p1Updated.updatedAt.getTime(), p1.updatedAt.getTime(), 'updatedAt changed');
  log('  ✓ pending row was replaced in place with preserved createdAt');

  // Restore amount for subsequent tests
  await submitProposal({
    emailId: 'em-0001', emailFrom: 'deposits@winpr', emailSubject: 'Deposit request #44812',
    receivedAt: now.toISOString(),
    extracted: { customerName: 'Yamil Moreli', phone: '7875551234', amount: 130, promoCode: null, isFirstDeposit: false, rawMessage: 'por favor acreditar' },
    wallet:    { phone: '7875551234', customer: 'Yamil Moreli', balance: 45 },
  });

  // ── 5. List + filter + summary ─────────────────────────────────────────────
  log('5. listProposals() filters');
  const pending = await listProposals({ status: 'pending' });
  assert.equal(pending.length, 3);
  const byPhone = await listProposals({ phone: '7875551234' });
  assert.equal(byPhone.length, 1); assert.equal(byPhone[0].extracted.phone, '7875551234');
  const byMin = await listProposals({ minAmount: 100 });
  assert.equal(byMin.length, 2, 'only rows ≥ $100 (130 + 200)');
  log('  ✓ status / phone / minAmount filters all work');

  log('6. summarizeDay() aggregation');
  const summary = await summarizeDay();
  assert.equal(summary.total, 3);
  assert.equal(summary.byStatus.pending, 3);
  // Matched: em-0001, em-0002 (2/3); mismatch: em-0003 (1/3)
  assert.equal(summary.matchRate, 66.7);
  assert.equal(summary.mismatchRate, 33.3);
  assert.equal(summary.phoneNotFoundRate, 33.3);
  // totalAmount counts pending+approved+executed; none rejected/failed → 130+200+75.57=405.57
  assert.equal(summary.totalAmount, 405.57);
  log(`  ✓ summary: total=${summary.total} matchRate=${summary.matchRate}% totalAmount=$${summary.totalAmount}`);

  // ── 7. Approve → record execution → failed path ────────────────────────────
  log('7. approve + record execution (happy)');
  await approveProposal(p1._id, userId);
  const p1Post = await getProposal(p1._id);
  assert.equal(p1Post!.status, 'approved');
  assert.equal(p1Post!.approvedBy, userId);
  assert.ok(p1Post!.approvedAt);

  const p1Executed = await recordExecution(p1._id, {
    txId: 'tx-smoke-0001', balanceBefore: 45, balanceAfter: 175,
    voucherApplied: null, evidenceScreenshot: 'exec_em-0001.png', error: null,
  });
  assert.equal(p1Executed.status, 'executed');
  assert.equal(p1Executed.execution!.txId, 'tx-smoke-0001');
  assert.equal(p1Executed.execution!.balanceAfter, 175);
  assert.equal(p1Executed.execution!.error, null);
  log(`  ✓ ${p1._id}: pending → approved → executed ($45 → $175)`);

  log('8. approve + record execution with error → failed');
  await approveProposal(p2._id, userId);
  const p2Failed = await recordExecution(p2._id, {
    txId: 'tx-smoke-0002', balanceBefore: 0, balanceAfter: null,
    voucherApplied: null, evidenceScreenshot: null, error: 'IWCS returned 500 during adjust-balance POST',
  });
  assert.equal(p2Failed.status, 'failed', 'non-null error → status=failed');
  assert.equal(p2Failed.execution!.error, 'IWCS returned 500 during adjust-balance POST');
  log(`  ✓ ${p2._id}: pending → approved → failed (error recorded)`);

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

  // ── 10. Reject path ────────────────────────────────────────────────────────
  log('10. reject path');
  await rejectProposal(p3._id, userId, 'phone not in IWCS — auto-rejected by operator');
  const p3Post = await getProposal(p3._id);
  assert.equal(p3Post!.status, 'rejected');
  assert.equal(p3Post!.rejectedBy, userId);
  assert.match(p3Post!.rejectionReason ?? '', /auto-rejected/);
  await expectError(() => approveProposal(p3._id, userId),
    /cannot be approved|status is "rejected"/, 'approve on rejected');
  log(`  ✓ ${p3._id}: pending → rejected, cannot be approved`);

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
