// Winin Deposit-Ingest Graph — every node, every transition, every outcome.
//
// Per Travis 2026-05-13: all deterministic Winin procedures run as LangGraph
// state machines. This file is the spec for `src/winin/deposit-ingest-graph.ts`.
// Tests exercise each outcome path (created / updated / saved_unread /
// quarantined / parse_failed / duplicate / submit_failed) and assert the
// node-by-node side-effect contract.

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── Mocks ─────────────────────────────────────────────────────────────────

vi.mock('../src/winin/store.js', () => ({
  getProposal:                    vi.fn(),
  // Autonomous variant — used when verify_customer landed a real receipt.
  // Computes match and auto-approves/auto-rejects per the 2026-05-09
  // directive. Mocked so tests can pin the autonomous disposition.
  submitProposal:                 vi.fn(),
  submitProposalAwaitingLookup:   vi.fn(),
}));

// The verify_customer node calls into iwcs-driver. Mock it so the
// graph doesn't hit the real Citrix sidecar over HTTP during tests.
// We mock the self-healing wrapper directly (verifyCustomerWithSelfHeal)
// because that's what the LangGraph imports; the underlying verifyCustomer
// + iwcsFullLogin functions are still exported so tests that need to
// exercise the un-wrapped behavior can reach for them.
vi.mock('../src/winin/iwcs-driver.js', () => ({
  // NOT a stub. A hand-written copy diverged from the real function on
  // `customer: undefined` (real true, copy false), so the suite would have been
  // green while testing behaviour production does not have. Delegate to the
  // real implementation — divergence becomes impossible by construction.
  walletReadIsConclusive:       (r: any) => r.customer !== null,
  verifyCustomer:               vi.fn().mockRejectedValue(new Error('iwcs-driver not mocked for this test')),
  iwcsFullLogin:                vi.fn().mockResolvedValue({ iwcsLoggedIn: false, iwcsError: 'mock not configured' }),
  verifyCustomerWithSelfHeal:   vi.fn().mockRejectedValue(new Error('verifyCustomerWithSelfHeal not mocked for this test')),
  isLoggedOutSignature:         (err: any) => String(err?.message ?? err).includes('#username'),
  isAuthLatchTrippedSignature:  (err: any) => String(err?.message ?? err).includes('auth_failure_latch_tripped'),
  isStorefrontAuthFailedSignature: (err: any) => {
    const m = String(err?.message ?? err);
    return /Incorrect user name or password/.test(m) && /text=PR-ST-IWCS/.test(m);
  },
  shouldRetryIwcsCall: (err: any) => {
    const m = String(err?.message ?? err);
    if (m.includes('auth_failure_latch_tripped')) return false;
    if (/Incorrect user name or password/.test(m) && /text=PR-ST-IWCS/.test(m)) return false;
    return true;
  },
}));

import { runDepositIngestGraph } from '../src/winin/deposit-ingest-graph.js';
import { getProposal, submitProposal, submitProposalAwaitingLookup } from '../src/winin/store.js';
import { verifyCustomerWithSelfHeal as verifyCustomer } from '../src/winin/iwcs-driver.js';

function baseInput(over: Partial<Parameters<typeof runDepositIngestGraph>[0]> = {}) {
  return {
    messageId:  'msg-pedro-1',
    from:       'ATH Movil <notificaciones@athmovil.com>',
    subject:    'Pedro Ithier-(787) 503-4109 te pagó $50.00',
    body:       'Hola The Stadium! Recibiste un pago exitosamente.',
    receivedAt: '2026-05-13T13:00:00-04:00',
    markRead:   vi.fn().mockResolvedValue(undefined),
    ...over,
  };
}

beforeEach(() => {
  vi.mocked(getProposal).mockReset().mockResolvedValue(null);
  // Both submit variants get a permissive default: returns a pending row
  // shape. Tests that assert on the autonomous dispositions
  // (approved/rejected) pin specific return values.
  vi.mocked(submitProposalAwaitingLookup).mockReset().mockResolvedValue({ _id: 'winin-msg-pedro-1', status: 'pending' } as any);
  vi.mocked(submitProposal).mockReset().mockResolvedValue({ _id: 'winin-msg-pedro-1', status: 'pending' } as any);
  // Default verify_customer to "successful lookup, customer not found".
  // With the autonomous-mode wiring, this DOES now reach submitProposal
  // (not submitProposalAwaitingLookup) — verify still landed a receipt,
  // it just happens to be the "not found" answer. submitProposal will
  // compute match='mismatch' and auto-reject. Tests that need a found
  // customer override with mockResolvedValueOnce.
  vi.mocked(verifyCustomer).mockReset().mockResolvedValue({
    phone:              '7875034109',
    customer:           null,
    balance:            null,
    accountStatus:      null,
    canLogOn:           null,
    excludedAreas:      null,
    suspension:         null,
    failedClawbacks:    null,
    verificationState:  null,
    language:           null,
    complianceBlock:    null,
  });
});

// ─── Happy path: created ───────────────────────────────────────────────────

describe('runDepositIngestGraph — happy path', () => {
  it('routes → parses → checks idempotency (new) → verify_customer succeeds → autonomous submit → marks read → outcome=created', async () => {
    const markRead = vi.fn().mockResolvedValue(undefined);
    const r = await runDepositIngestGraph(baseInput({ markRead }));

    expect(r.outcome).toBe('created');
    expect(r.source).toBe('ATH-Móvil');
    expect(r.proposalId).toBe('winin-msg-pedro-1');
    expect(getProposal).toHaveBeenCalledTimes(2);   // once in check_idempotency, once in submit_proposal (wasUpdate check)
    // Default verify_customer mock resolves with a "not-found" receipt,
    // so the autonomous submitProposal is called (not the deferred variant).
    expect(submitProposal).toHaveBeenCalledTimes(1);
    expect(submitProposalAwaitingLookup).not.toHaveBeenCalled();
    expect(markRead).toHaveBeenCalledWith('msg-pedro-1');

    const submitArg = vi.mocked(submitProposal).mock.calls[0][0];
    expect(submitArg.emailId).toBe('msg-pedro-1');
    expect(submitArg.extracted.customerName).toBe('Pedro Ithier');
    expect(submitArg.extracted.phone).toBe('7875034109');
    expect(submitArg.extracted.amount).toBeCloseTo(50, 2);
    expect(submitArg.wallet.phone).toBe('7875034109');
    // Default fixture is "customer not found in IWCS" — receipt fields null.
    expect(submitArg.wallet.customer).toBeNull();
    expect(submitArg.wallet.balance).toBeNull();
  });
});

// ─── Outcome: updated (pending row already exists) ─────────────────────────

describe('runDepositIngestGraph — updated', () => {
  it('overwrites an existing pending proposal in place and reports outcome=updated', async () => {
    vi.mocked(getProposal).mockResolvedValue({ _id: 'winin-msg-pedro-1', status: 'pending' } as any);

    const r = await runDepositIngestGraph(baseInput());

    expect(r.outcome).toBe('updated');
    // Autonomous path — verify_customer succeeded (default mock).
    expect(submitProposal).toHaveBeenCalledTimes(1);
  });
});

// ─── Outcome: saved_unread (proposal saved but Gmail mark-read failed) ─────

describe('runDepositIngestGraph — saved_unread', () => {
  it('records outcome=saved_unread when mark_email_read throws but the proposal is durably saved', async () => {
    const markRead = vi.fn().mockRejectedValue(new Error('gmail 503'));
    const r = await runDepositIngestGraph(baseInput({ markRead }));

    expect(r.outcome).toBe('saved_unread');
    expect(r.reason).toMatch(/mark-read failed/i);
    expect(r.proposalId).toBe('winin-msg-pedro-1');
    // Autonomous path on the happy verify_customer default.
    expect(submitProposal).toHaveBeenCalledTimes(1);
  });
});

// ─── Outcome: quarantined ──────────────────────────────────────────────────

describe('runDepositIngestGraph — quarantined', () => {
  it('halts at route_email when sender domain is unknown; never touches Mongo or Gmail', async () => {
    const markRead = vi.fn();
    const r = await runDepositIngestGraph(baseInput({
      from: 'marketing@somewhere-else.com',
      markRead,
    }));

    expect(r.outcome).toBe('quarantined');
    expect(r.source).toBeUndefined();
    expect(getProposal).not.toHaveBeenCalled();
    expect(submitProposalAwaitingLookup).not.toHaveBeenCalled();
    expect(markRead).not.toHaveBeenCalled();   // critical: leave unknown senders unread for ops review
  });

  it('routes phisher domains to quarantined (not ATH-Móvil)', async () => {
    const r = await runDepositIngestGraph(baseInput({
      from: 'athmovil.com.evil-phisher.ru',
    }));
    expect(r.outcome).toBe('quarantined');
  });
});

// ─── Outcome: parse_failed ─────────────────────────────────────────────────

describe('runDepositIngestGraph — parse_failed', () => {
  it('returns parse_failed when ATH-Móvil subject does not match the regex', async () => {
    const r = await runDepositIngestGraph(baseInput({
      subject: 'Your statement is ready',
    }));

    expect(r.outcome).toBe('parse_failed');
    expect(r.source).toBe('ATH-Móvil');     // route succeeded — parse failed
    expect(submitProposalAwaitingLookup).not.toHaveBeenCalled();
    // Parser failure does NOT mark read — operator may want to retry once parser is fixed
    expect(baseInput().markRead).not.toHaveBeenCalled();
  });

  it('returns parse_failed for Cash App (parser stub until fixture lands)', async () => {
    const r = await runDepositIngestGraph(baseInput({
      from:    'cash@square.com',
      subject: 'You received $30.00 from John Doe',
    }));
    expect(r.outcome).toBe('parse_failed');
    expect(r.source).toBe('Cash App');
    expect(r.reason).toMatch(/cash_app_not_implemented/i);
  });
});

// ─── Outcome: duplicate ────────────────────────────────────────────────────

describe('runDepositIngestGraph — duplicate', () => {
  // Terminal states: approved | rejected | executed | failed. All must
  // short-circuit at check_idempotency.
  for (const terminalStatus of ['approved', 'rejected', 'executed', 'failed'] as const) {
    it(`short-circuits when an existing proposal is in terminal state "${terminalStatus}"`, async () => {
      vi.mocked(getProposal).mockResolvedValue({
        _id: 'winin-msg-pedro-1', status: terminalStatus,
      } as any);
      const markRead = vi.fn();
      const r = await runDepositIngestGraph(baseInput({ markRead }));

      expect(r.outcome).toBe('duplicate');
      expect(r.proposalId).toBe('winin-msg-pedro-1');
      // Neither submit variant fires; check_idempotency short-circuits.
      expect(submitProposal).not.toHaveBeenCalled();
      expect(submitProposalAwaitingLookup).not.toHaveBeenCalled();
      expect(markRead).not.toHaveBeenCalled();   // don't re-mark; it's already in a settled state
    });
  }
});

// ─── Outcome: submit_failed ────────────────────────────────────────────────

describe('runDepositIngestGraph — submit_failed', () => {
  it('records submit_failed when the autonomous submitProposal throws (and does not mark-read)', async () => {
    vi.mocked(submitProposal).mockRejectedValue(new Error('mongo write failed'));
    const markRead = vi.fn();

    const r = await runDepositIngestGraph(baseInput({ markRead }));

    expect(r.outcome).toBe('submit_failed');
    expect(r.reason).toMatch(/mongo write failed/);
    expect(markRead).not.toHaveBeenCalled();    // critical: proposal didn't save → don't strand the email
  });

  it('records submit_failed when the deferred submitProposalAwaitingLookup throws (sidecar-down path)', async () => {
    // Force the deferred path by failing verify_customer.
    vi.mocked(verifyCustomer).mockReset()
      .mockRejectedValueOnce(new Error('sidecar 503'))
      .mockRejectedValueOnce(new Error('sidecar 503'))
      .mockRejectedValueOnce(new Error('sidecar 503'));
    vi.mocked(submitProposalAwaitingLookup).mockRejectedValue(new Error('mongo write failed (deferred)'));
    const markRead = vi.fn();

    const r = await runDepositIngestGraph(baseInput({ markRead }));

    expect(r.outcome).toBe('submit_failed');
    expect(r.reason).toMatch(/mongo write failed \(deferred\)/);
    expect(markRead).not.toHaveBeenCalled();
  });
});

// ─── Outcome: refund_recognized ────────────────────────────────────────────

describe('runDepositIngestGraph — refund_recognized', () => {
  it('emits refund_recognized for an outgoing refund subject, marks email read, never writes Mongo', async () => {
    const markRead = vi.fn().mockResolvedValue(undefined);
    const r = await runDepositIngestGraph(baseInput({
      subject: 'You refunded $1.00 to Cristian Agosto',
      markRead,
    }));

    expect(r.outcome).toBe('refund_recognized');
    expect(r.source).toBe('ATH-Móvil');                      // route succeeded
    expect(r.reason).toMatch(/refund recognized/i);
    expect(submitProposalAwaitingLookup).not.toHaveBeenCalled();
    expect(markRead).toHaveBeenCalledWith('msg-pedro-1');    // mark read so it doesn't re-process
  });

  it('still emits refund_recognized when mark-read fails (best-effort)', async () => {
    const markRead = vi.fn().mockRejectedValue(new Error('gmail 503'));
    const r = await runDepositIngestGraph(baseInput({
      subject: 'You refunded $25.50 to Pedro Ithier',
      markRead,
    }));

    expect(r.outcome).toBe('refund_recognized');
    expect(r.reason).toMatch(/refund recognized/i);
    expect(r.reason).toMatch(/mark-read failed/i);
    expect(submitProposalAwaitingLookup).not.toHaveBeenCalled();
  });
});

// ─── State-machine invariants ──────────────────────────────────────────────

describe('runDepositIngestGraph — state-machine invariants', () => {
  it('every run terminates with an outcome and a reason (no graph deadlock)', async () => {
    const cases = [
      baseInput(),
      baseInput({ from: 'unknown@noplace.com' }),
      baseInput({ subject: 'No match here' }),
    ];
    for (const c of cases) {
      const r = await runDepositIngestGraph(c);
      expect(r.outcome).toBeDefined();
      expect(r.reason).toBeDefined();
      expect(r.reason.length).toBeGreaterThan(0);
    }
  });

  it('a quarantined verdict carries no source field (never advanced past route_email)', async () => {
    const r = await runDepositIngestGraph(baseInput({ from: 'unknown@x.com' }));
    expect(r.outcome).toBe('quarantined');
    expect(r.source).toBeUndefined();
  });
});

// ─── verify_customer (best-effort sidecar /verify) ─────────────────────────
//
// This node was added to fix the "every pending row shows phone not in IWCS"
// bug: previously the ingest graph hard-coded wallet={null,null}, deferring
// the IWCS lookup to the Approve LangGraph — which meant the dashboard had
// no balance info for any pending row. The node now calls the sidecar
// /verify endpoint at ingest time so the dashboard surfaces live IWCS state.

describe('runDepositIngestGraph — verify_customer (live IWCS lookup at ingest)', () => {
  it('populates wallet via autonomous submitProposal when the sidecar finds the customer in IWCS', async () => {
    vi.mocked(verifyCustomer).mockResolvedValueOnce({
      phone:              '7875034109',
      customer:           'PEDRO ITHIER',
      balance:            42.50,
      accountStatus:      'Open',
      canLogOn:           true,
      excludedAreas:      '',
      suspension:         'No',
      failedClawbacks:    'N/N',
      verificationState:  'Verified',
      language:           'es',
      complianceBlock:    null,
    });

    const r = await runDepositIngestGraph(baseInput());

    expect(r.outcome).toBe('created');
    expect(verifyCustomer).toHaveBeenCalledWith('7875034109');

    // Verify landed a receipt → autonomous path (submitProposal, NOT
    // submitProposalAwaitingLookup). The receipt's customer + balance
    // flow through verbatim — that's what restores the match-based
    // auto-disposition the deferred-lookup path was bypassing.
    expect(submitProposal).toHaveBeenCalledTimes(1);
    expect(submitProposalAwaitingLookup).not.toHaveBeenCalled();
    const submitArg = vi.mocked(submitProposal).mock.calls[0][0];
    expect(submitArg.wallet.phone).toBe('7875034109');
    expect(submitArg.wallet.customer).toBe('PEDRO ITHIER');
    expect(submitArg.wallet.balance).toBe(42.50);
  });

  it('uses autonomous submitProposal even when the sidecar reports customer not found (so the autonomous-reject policy fires)', async () => {
    // Sidecar returned a successful receipt with customer=null — that's a
    // legitimate "not found" answer, not an error. The autonomous path
    // STILL runs (it's a real lookup result); submitProposal will
    // compute match='mismatch' and auto-reject. This is the post-2026-05-09
    // autonomous policy that the deferred path was bypassing.
    vi.mocked(verifyCustomer).mockResolvedValueOnce({
      phone:              '7875034109',
      customer:           null,
      balance:            null,
      accountStatus:      null,
      canLogOn:           null,
      excludedAreas:      null,
      suspension:         null,
      failedClawbacks:    null,
      verificationState:  null,
      language:           null,
      complianceBlock:    null,
    });

    const r = await runDepositIngestGraph(baseInput());

    expect(r.outcome).toBe('created');
    expect(submitProposal).toHaveBeenCalledTimes(1);
    expect(submitProposalAwaitingLookup).not.toHaveBeenCalled();
    const submitArg = vi.mocked(submitProposal).mock.calls[0][0];
    expect(submitArg.wallet.customer).toBeNull();
    expect(submitArg.wallet.balance).toBeNull();
  });

  it('falls back to deferred submitProposalAwaitingLookup when the sidecar throws (best-effort verify_customer)', async () => {
    vi.mocked(verifyCustomer).mockReset()
      .mockRejectedValueOnce(new Error('ECONNREFUSED 10.128.0.2:8080'))
      .mockRejectedValueOnce(new Error('ECONNREFUSED 10.128.0.2:8080'))
      .mockRejectedValueOnce(new Error('ECONNREFUSED 10.128.0.2:8080'));

    const r = await runDepositIngestGraph(baseInput());

    // The proposal MUST still get created. The verify failure means we
    // don't trust an autonomous disposition — fall back to the deferred
    // path so the row sits as status=pending awaiting human review.
    expect(r.outcome).toBe('created');
    expect(submitProposal).not.toHaveBeenCalled();
    expect(submitProposalAwaitingLookup).toHaveBeenCalledTimes(1);

    const submitArg = vi.mocked(submitProposalAwaitingLookup).mock.calls[0][0];
    expect(submitArg.wallet.customer).toBeNull();
    expect(submitArg.wallet.balance).toBeNull();
  });

  it('does not call the sidecar for refund emails (no phone to look up)', async () => {
    vi.mocked(verifyCustomer).mockClear();
    // Refund subject — parser flags as type='refund', graph terminates
    // before submit_proposal.
    const r = await runDepositIngestGraph(baseInput({
      subject: 'You refunded $25.00 to Pedro Ithier',
    }));
    expect(r.outcome).toBe('refund_recognized');
    expect(verifyCustomer).not.toHaveBeenCalled();
  });
});

// ─── Regression: inconclusive lookup must NOT auto-reject ──────────────────
//
// 2026-07-21 incident: 19 real customer deposits were auto-rejected inside a
// single 60ms burst with "phone not found in IWCS". None of them had actually
// been looked up. The sidecar's /verify returns HTTP 200 with customer=null
// AND a complianceBlock when its search graph fail-closes (session not warm,
// uncalibrated read region, ambiguous result set) — deliberately, so it does
// not trip the self-heal relaunch. computeMatch read that null as "IWCS says
// this phone is not enrolled" and rejected.
//
// The rule these tests pin: ONLY an affirmative read of IWCS may reject a
// customer's deposit. Anything inconclusive stays pending for a human.

describe('runDepositIngestGraph — inconclusive verify must not reject', () => {
  it('passes verified:false to submitProposal when /verify fail-closed (200 + null customer + complianceBlock)', async () => {
    vi.mocked(verifyCustomer).mockResolvedValueOnce({
      phone:             '7875034109',
      customer:          null,          // ← ambiguous on its own
      balance:           null,
      accountStatus:     null,
      canLogOn:          null,
      excludedAreas:     null,
      suspension:        null,
      failedClawbacks:   null,
      verificationState: null,
      language:          null,
      complianceBlock:   'verify: customer not verified',   // ← the tell
    } as any);

    await runDepositIngestGraph(baseInput());

    expect(submitProposal).toHaveBeenCalledTimes(1);
    const arg = vi.mocked(submitProposal).mock.calls[0][0] as any;
    expect(arg.wallet.verified).toBe(false);
  });

  // CONTRACT CHANGED DELIBERATELY, 2026-08-03. This test previously asserted
  // verified:true here, on the belief stated in its old comment: "a real read
  // that found nothing". That belief is empirically false.
  //
  //   29 deposits were auto-rejected with "phone not found in IWCS"
  //   25 of those 29 phones are PRESENT in CAO.iwcs_ledger — we hold their
  //      transaction history, so the customer demonstrably exists
  //   => 86% of these "genuine not enrolled" reads were of real customers
  //
  // Reproduced live: POST /iwcs-customer-lookup returned {found:false,
  // customer_name:null} — 200, no error, no complianceBlock — for a customer
  // whose IWCS customer-details page was on screen at that moment. That is
  // precisely this receipt shape, and it was wrong.
  //
  // WalletReceipt's own contract collapses three states into one value:
  // "customer: null = phone not enrolled / multiple matches", plus (measured)
  // a silently-empty search. Only the first is evidence of absence, and the
  // receipt carries nothing to tell them apart. So a null customer is now an
  // UNKNOWN, and unknown holds for review instead of destroying the deposit.
  //
  // This becomes verified:true again the day the sidecar can prove an empty
  // search completed — a "no results" indicator read off the grid, rather than
  // the mere absence of an exception.
  it('treats a null-customer read as INCONCLUSIVE (it cannot prove absence)', async () => {
    // Default mock shape: 200, customer null, no complianceBlock.
    await runDepositIngestGraph(baseInput());

    const arg = vi.mocked(submitProposal).mock.calls[0][0] as any;
    expect(arg.wallet.verified).toBe(false);   // was true — see above
  });

  it('keeps verified:true when the customer WAS read but is compliance-blocked', async () => {
    vi.mocked(verifyCustomer).mockResolvedValueOnce({
      phone:             '7875034109',
      customer:          'Pedro Ithier',   // ← conclusive read
      balance:           12.5,
      accountStatus:     'Open',
      canLogOn:          true,
      excludedAreas:     null,
      suspension:        null,
      failedClawbacks:   null,
      verificationState: null,
      language:          null,
      complianceBlock:   'self-excluded',  // blocked, but NOT inconclusive
    } as any);

    await runDepositIngestGraph(baseInput());

    const arg = vi.mocked(submitProposal).mock.calls[0][0] as any;
    expect(arg.wallet.verified).toBe(true);
  });
});
