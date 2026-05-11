// Winin pipeline test run — synthesizes a DepositCandidate and walks it
// through the live production graph against the live production Mongo
// (so the audit row is real and queryable). With WININ_LIVE unset (the
// production default), the graph SHOULD refuse at the connectVpn node
// because NotImplementedDriver returns {ok:false} from every method.
//
// This is the Winin equivalent of scripts/verify-veracity-fixes.ts.
// What it proves end-to-end:
//   1. runGate accepts a valid operatorMemo (no impersonation refusal)
//   2. recordAuditPending writes a real row to winin_deposit_events
//   3. The graph progresses past audit-pending into connectivity
//   4. NotImplementedDriver triggers vpn_failed (proves fail-closed)
//   5. completeAudit persists reasonCode='vpn_failed' (V1 working)
//   6. The audit row is queryable with the structured code

import { runWininDepositGraph } from '../src/winin/deposit-graph.js';
import { wininDepositsCol, ensureWininDepositIndexes } from '../src/winin/audit_store.js';
import type { DepositCandidate } from '../src/winin/types.js';

async function main() {
  if (!process.env.MONGO_URI) {
    console.error('MONGO_URI must be set (use the prod secret)');
    process.exit(1);
  }

  // Indexes are normally created by server bootstrap; ensure here so a
  // first-ever test run against a fresh DB still works.
  await ensureWininDepositIndexes();

  // Synthesized candidate — does NOT collide with any real future deposit
  // because the transaction_ref is namespaced with WIN-TEST and a timestamp.
  const candidate: DepositCandidate = {
    customer_name:   'Test Customer',
    customer_phone:  '939-000-0000',
    customer_email:  'test@example.invalid',
    source:          'ATH-Móvil',
    amount_cents:    100,                                           // $1.00
    transaction_ref: `WIN-TEST-${Date.now()}`,
    raw_email_id:    `test-run-${Date.now()}@scripts`,
  };

  // operatorMemo is a fictitious bot nickname for this test; the real
  // value comes from Carlos. Anything that ISN'T empty and ISN'T "deal
  // approved" passes the gate.
  const operatorMemo = 'winin-test-run-bot';

  const user = { userId: 'test-runner', name: 'Test Runner', email: 'test-runner@scripts' };

  console.log('Test run starting…');
  console.log('  transaction_ref:', candidate.transaction_ref);
  console.log('  operatorMemo:    ', operatorMemo);
  console.log('  WININ_LIVE:      ', process.env.WININ_LIVE ?? '(unset — driver will refuse at vpn_failed)');
  console.log();

  const t0 = Date.now();
  const result = await runWininDepositGraph({ candidate, operatorMemo, user });
  const elapsed = Date.now() - t0;

  console.log('Graph result:');
  console.log('  outcome:       ', result.outcome);
  console.log('  reasonCode:    ', result.reasonCode);
  console.log('  reason:        ', (result.reason ?? '').slice(0, 200));
  console.log('  auditEventId:  ', result.auditEventId);
  console.log('  duration:      ', `${elapsed}ms`);
  console.log();

  // Now read the audit row back and assert the chain-of-custody fields.
  if (result.auditEventId) {
    const col = await wininDepositsCol();
    const row = await col.findOne({ _id: result.auditEventId });
    if (!row) {
      console.error('FAIL: audit row not found despite auditEventId returned');
      process.exit(1);
    }
    console.log('Audit row (winin_deposit_events):');
    console.log('  _id:             ', row._id);
    console.log('  status:          ', row.status);
    console.log('  reasonCode:      ', row.reasonCode);
    console.log('  errorMessage:    ', (row.errorMessage ?? '').slice(0, 150));
    console.log('  transaction_ref: ', row.transaction_ref);
    console.log('  source:          ', row.source);
    console.log('  startedAt:       ', row.startedAt);
    console.log('  completedAt:     ', row.completedAt);
    console.log('  attemptNumber:   ', row.attemptNumber);
    console.log();

    // V1 verification — reasonCode must be structured, not null
    const v1Pass = row.reasonCode !== null && row.reasonCode !== undefined;
    console.log(v1Pass ? '✓ V1 PASS — reasonCode persisted to audit log' : '✗ V1 FAIL — reasonCode is null/undefined');

    // Fail-closed verification — driver SHOULD have refused at connectVpn
    const failClosedPass = row.status === 'failed' && row.reasonCode === 'vpn_failed';
    console.log(failClosedPass ? '✓ FAIL-CLOSED PASS — NotImplementedDriver refused at connectVpn' : `✗ FAIL-CLOSED FAIL — expected status=failed reasonCode=vpn_failed, got status=${row.status} reasonCode=${row.reasonCode}`);

    // Chain-of-custody — startedAt and completedAt both populated
    const custodyPass = row.startedAt instanceof Date && row.completedAt instanceof Date;
    console.log(custodyPass ? '✓ CHAIN-OF-CUSTODY PASS — startedAt + completedAt both stamped' : '✗ CHAIN-OF-CUSTODY FAIL');

    if (!v1Pass || !failClosedPass || !custodyPass) process.exit(1);
  } else {
    // If the graph refused before recordAuditPending, no auditEventId.
    // That happens when operatorMemo fails the gate — which we set valid,
    // so this branch should be unreachable.
    console.error('FAIL: graph returned no auditEventId — runGate refused before recordAuditPending');
    process.exit(1);
  }

  console.log();
  console.log('Test run complete.');
  process.exit(0);
}

main().catch(err => {
  console.error('Test run threw:', err);
  process.exit(1);
});
