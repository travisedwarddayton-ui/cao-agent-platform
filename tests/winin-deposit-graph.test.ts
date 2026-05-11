// Winin Deposit Graph — TDD specification.
//
// THESE TESTS WILL FAIL until `src/winin/deposit-graph.ts` exists. That's
// the point: this file codifies every requirement extracted from the
// 2026-03-18 Zoom walkthrough memo (`~/winin-corpus/memos/20260318 182145.txt`)
// and the architecture decision log (`~/winin-corpus/architecture.md`).
//
// Every test comment cites the memo line or architecture section it's
// proving. Do not relax any assertion without updating both the test AND
// the corresponding evidence anchor in `docs/winin-deposit-graph.md`.
//
// Implementation guidance: build the graph nodes in the order they appear
// in this file. The order matches the natural pipeline (gate → audit →
// connect → lookup → verify → navigate → submit → verify-delta → audit).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';

// ─── Module-level mocks ─────────────────────────────────────────────────────
// The graph will import these. Mocking them keeps the tests deterministic
// and lets us drive every refusal path explicitly.

vi.mock('../src/winin/audit_store.js', () => ({
  recordDepositAttempt:   vi.fn(),
  completeDepositAttempt: vi.fn(),
  acquireCustomerLock:    vi.fn(),
  releaseCustomerLock:    vi.fn(),
}));

vi.mock('../src/winin/iwcs-driver.js', () => ({
  connectVpn:      vi.fn(),
  launchCitrix:    vi.fn(),
  launchIwcs:      vi.fn(),
  findCustomerByPhone: vi.fn(),
  readCustomerBalance: vi.fn(),
  readBalanceStable:   vi.fn(),
  navigateAdjustFunds: vi.fn(),
  openTopUpForm:   vi.fn(),
  fillTopUpForm:   vi.fn(),
  submitTopUp:     vi.fn(),
  readLedgerRef:   vi.fn(),
  currentScreenTitle: vi.fn(),
  captureScreenshot:  vi.fn(),
  // The literal map and class export need to be replaced too — the
  // graph imports IWCS_LITERALS from the same module.
  IWCS_LITERALS: {
    screenAdjustFunds:    () => 'Adjust Funds',
    screenManagePayments: () => 'Manage Payments',
    sourceDropdown: (s: string) => s,
  },
}));

// Imports under test — these resolve once the modules exist. Tests will
// fail with ERR_MODULE_NOT_FOUND until then. That's the green-light to
// start building.
import { runWininDepositGraph } from '../src/winin/deposit-graph.js';
import type {
  DepositCandidate,
  WininDepositReason,
} from '../src/winin/types.js';
import {
  recordDepositAttempt,
  completeDepositAttempt,
  acquireCustomerLock,
  releaseCustomerLock,
} from '../src/winin/audit_store.js';
import {
  connectVpn,
  launchCitrix,
  launchIwcs,
  findCustomerByPhone,
  readCustomerBalance,
  readBalanceStable,
  navigateAdjustFunds,
  openTopUpForm,
  fillTopUpForm,
  submitTopUp,
  readLedgerRef,
  currentScreenTitle,
} from '../src/winin/iwcs-driver.js';

// ─── Fixtures ──────────────────────────────────────────────────────────────
//
// `validCandidate` reflects the canonical demo memo example: a $4 ATH-Móvil
// deposit for a customer at PR mobile prefix 939, submitted at 1:27 PM
// (memo lines 90-94). The exact name "Jose Rodriguez" is a placeholder
// from findings.md.

const validCandidate: DepositCandidate = {
  customer_name:    'Jose Rodriguez',
  customer_phone:   '939-555-1234',
  customer_email:   'jose@example.com',
  source:           'ATH-Móvil',
  amount_cents:     400,            // $4.00, per memo 20260318 182145:90
  transaction_ref:  'ATH-TX-ABC123',
  raw_email_id:     'msg-abc',
};

const validUser = { userId: 'bot-1', name: 'Winin Bot', email: 'bot@winpr.example' };

const validOperatorMemo = 'bot-approved-1';   // bot's assigned nickname, NOT Carlos's

const validIwcsCustomer = {
  name:    'Jose Rodriguez',
  phone:   '939-555-1234',
  balance: 0,
};

// Reset all mocks before each test and set up the happy-path defaults.
// Individual tests override specific mocks to drive refusal paths.
beforeEach(() => {
  vi.clearAllMocks();
  // Reset env that earlier tests may have mutated.
  delete process.env.WININ_MAX_DEPOSIT_CENTS;
  delete process.env.WININ_STRICT_ZERO_EPSILON;

  (recordDepositAttempt as Mock).mockResolvedValue('audit-id-1');
  (completeDepositAttempt as Mock).mockResolvedValue(undefined);
  (acquireCustomerLock as Mock).mockResolvedValue(true);
  (releaseCustomerLock as Mock).mockResolvedValue(undefined);
  (connectVpn as Mock).mockResolvedValue({ ok: true });
  (launchCitrix as Mock).mockResolvedValue({ ok: true, session: 'citrix-1' });
  (launchIwcs as Mock).mockResolvedValue({ ok: true, page: 'iwcs-page-1' });
  // Driver now returns ARRAY of matches; default is exactly one.
  (findCustomerByPhone as Mock).mockResolvedValue([validIwcsCustomer]);
  // The graph uses readBalanceStable (two-read wrapper) — not the raw
  // readCustomerBalance. Default to a stable read of $0 before / $4 after.
  (readBalanceStable as Mock)
    .mockResolvedValueOnce({ balance: 0, reads: [0, 0] })
    .mockResolvedValueOnce({ balance: 4, reads: [4, 4] });
  (readCustomerBalance as Mock).mockResolvedValue(0);
  (navigateAdjustFunds as Mock).mockResolvedValue({ ok: true });
  (openTopUpForm as Mock).mockResolvedValue({ ok: true });
  (fillTopUpForm as Mock).mockResolvedValue({ ok: true });
  (submitTopUp as Mock).mockResolvedValue({ ok: true });
  (readLedgerRef as Mock).mockResolvedValue('LEDGER-XYZ-789');
  (currentScreenTitle as Mock).mockResolvedValue('Adjust Funds');
});

// ═══════════════════════════════════════════════════════════════════════════
// NODE 1 — runGate (pre-action refusal: operator memo must be assigned)
// ═══════════════════════════════════════════════════════════════════════════

describe('Node 1 — runGate', () => {
  // Memo 20260318 182145:95-96: "the deal approved. That's my, that's my
  // nickname." → operator memo is per-staff; bot must have its own
  // assigned nickname. Architecture.md §3.F.5: "Until assigned, the
  // agent must refuse to write." This is the fail-closed default.
  it('refuses with operator_memo_unset when WININ_OPERATOR_MEMO is empty', async () => {
    const result = await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: '',
      user:         validUser,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe<WininDepositReason>('operator_memo_unset');
    // Critical: NO audit row written, no Citrix touched
    expect(recordDepositAttempt).not.toHaveBeenCalled();
    expect(connectVpn).not.toHaveBeenCalled();
  });

  // Same anti-requirement, second angle: bot cannot impersonate Carlos.
  // Memo 20260318 182145:95-96 establishes "deal approved" as Carlos's
  // PERSONAL nickname. If env is set to that string, refuse — the bot
  // would be writing audit rows as if Carlos did them.
  it('refuses when operatorMemo equals a known human nickname ("deal approved")', async () => {
    const result = await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: 'deal approved',
      user:         validUser,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('operator_memo_unset');
    expect(result.reason).toContain('Carlos');   // must explain WHY
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// NODE 2 — recordAuditPending
// ═══════════════════════════════════════════════════════════════════════════

describe('Node 2 — recordAuditPending', () => {
  it('writes a pending audit row BEFORE touching Citrix', async () => {
    await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(recordDepositAttempt).toHaveBeenCalledOnce();
    expect(connectVpn).toHaveBeenCalledOnce();
    // Order: audit BEFORE connect. If we crash mid-VPN, the audit row
    // exists at status='pending' so we know an attempt was started.
    const auditCall   = (recordDepositAttempt as Mock).mock.invocationCallOrder[0];
    const connectCall = (connectVpn as Mock).mock.invocationCallOrder[0];
    expect(auditCall).toBeLessThan(connectCall);
  });

  // V2 pattern from CAO 4cba771: Mongo down at audit-pending time aborts
  // the run before any IWCS state is touched. Architecture.md §I:
  // "strict-zero source of truth" — no IWCS write without a corresponding
  // audit row.
  it('refuses with audit_pending_failed when recordDepositAttempt throws', async () => {
    (recordDepositAttempt as Mock).mockRejectedValue(new Error('mongo down'));
    const result = await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('audit_pending_failed');
    expect(connectVpn).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// NODE 3-5 — connectVpn / launchCitrix / launchIwcs (connectivity layer)
// ═══════════════════════════════════════════════════════════════════════════
//
// Memo 20260422 151804:4 — "no I will I will need the VPN" (VPN required).
// Memo 20260428:189 — "no API to get around Citrix" (Citrix-only).
// Memo 20260318 182145:83-84 — "the badger" (IWCS).

describe('Node 3 — connectVpn', () => {
  it('refuses with vpn_failed when VPN cannot establish', async () => {
    (connectVpn as Mock).mockResolvedValue({ ok: false, error: 'fortigate timeout' });
    const result = await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('vpn_failed');
    expect(launchCitrix).not.toHaveBeenCalled();
  });
});

describe('Node 4 — launchCitrix', () => {
  it('refuses with citrix_failed when Citrix Workspace cannot launch', async () => {
    (launchCitrix as Mock).mockResolvedValue({ ok: false, error: 'auth rejected' });
    const result = await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('citrix_failed');
    expect(launchIwcs).not.toHaveBeenCalled();
  });
});

describe('Node 5 — launchIwcs', () => {
  it('refuses with iwcs_launch_failed when IWCS app does not load', async () => {
    (launchIwcs as Mock).mockResolvedValue({ ok: false, error: 'app crashed' });
    const result = await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('iwcs_launch_failed');
    expect(findCustomerByPhone).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// NODE 6 — lookupCustomer (phone-only; architecture.md §4.6.2)
// ═══════════════════════════════════════════════════════════════════════════
//
// Anti-requirement §4.6.2: "Never look up by name." The lookup must use
// candidate.customer_phone. Memo 20260318 182145 (paraphrased in
// findings.md): "search by mobile number (primary key)".

describe('Node 6 — lookupCustomer', () => {
  it('looks up by phone, NOT by name', async () => {
    await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(findCustomerByPhone).toHaveBeenCalledWith(
      expect.anything(),                       // iwcs page
      validCandidate.customer_phone,           // exact phone value
    );
    // findCustomerByName must NOT exist on the driver — verifying by
    // absence of any call with the name string in arguments.
    const calls = (findCustomerByPhone as Mock).mock.calls.flat();
    expect(calls).not.toContain(validCandidate.customer_name);
  });

  it('captures balanceBefore at lookup so verifyBalanceDelta has a baseline', async () => {
    await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    // readBalanceStable wraps readCustomerBalance — called once at lookup,
    // once after submit. (Mitigation 3 — see new tests below.)
    expect(readBalanceStable).toHaveBeenCalledTimes(2);
  });

  it('refuses with customer_not_found when phone lookup returns []', async () => {
    (findCustomerByPhone as Mock).mockResolvedValue([]);
    const result = await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('customer_not_found');
    expect(navigateAdjustFunds).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// NODE 7 — verifyName (exact match, no fuzzy; architecture.md §4.6.3)
// ═══════════════════════════════════════════════════════════════════════════
//
// Anti-requirement §4.6.3: "Never credit on name mismatch (refuse +
// quarantine)." Normalize (trim + collapse whitespace + lowercase) then
// require strict equality. No Levenshtein, no "close enough."

describe('Node 7 — verifyName', () => {
  it('passes when normalized names match exactly', async () => {
    (findCustomerByPhone as Mock).mockResolvedValue([{
      ...validIwcsCustomer,
      name: '  jose   rodriguez  ',     // whitespace + case differs
    }]);
    const result = await runWininDepositGraph({
      candidate:    { ...validCandidate, customer_name: 'Jose Rodriguez' },
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    // Match after normalization — proceeds to navigateAdjustFunds
    expect(navigateAdjustFunds).toHaveBeenCalled();
  });

  it('refuses with name_mismatch on a single-letter difference (no fuzzy match)', async () => {
    (findCustomerByPhone as Mock).mockResolvedValue([{
      ...validIwcsCustomer,
      name: 'Jose Rodriquez',          // Q instead of G — typo in IWCS
    }]);
    const result = await runWininDepositGraph({
      candidate:    { ...validCandidate, customer_name: 'Jose Rodriguez' },
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('name_mismatch');
    // Reason must include BOTH names so operator console can render side-by-side
    expect(result.reason).toContain('Jose Rodriguez');
    expect(result.reason).toContain('Jose Rodriquez');
    expect(navigateAdjustFunds).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// NODE 8 — navigateToTopUp (THE canonical guardrail; memo 20260318 182145:85-89)
// ═══════════════════════════════════════════════════════════════════════════
//
// Memo 20260318 182145:85-87 is the SOURCE of anti-requirement §4.6.1:
//
//   85: I will go to manage payments.
//   86: No, I'm sorry.
//   87: I will go to adjust fans.    (whisper: "Adjust Funds")
//
// Carlos caught himself starting to say "manage payments" and corrected.
// The guardrail must fail-closed if the agent ever lands on Manage Payments.

describe('Node 8 — navigateToTopUp', () => {
  it('refuses with wrong_screen if currentScreenTitle is "Manage Payments"', async () => {
    (currentScreenTitle as Mock).mockResolvedValue('Manage Payments');
    const result = await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('wrong_screen');
    expect(result.reason).toContain('Manage Payments');
    // The form must NOT be filled, submit must NOT fire
    expect(fillTopUpForm).not.toHaveBeenCalled();
    expect(submitTopUp).not.toHaveBeenCalled();
  });

  it('refuses with wrong_screen if currentScreenTitle is anything other than Adjust Funds', async () => {
    (currentScreenTitle as Mock).mockResolvedValue('Customer Account');   // some random screen
    const result = await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('wrong_screen');
  });

  it('refuses with form_load_failed if Top Up form does not open', async () => {
    (openTopUpForm as Mock).mockResolvedValue({ ok: false, error: 'modal stuck' });
    const result = await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('form_load_failed');
    expect(submitTopUp).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// NODE 9 — submitTopUp (form fields per memo 20260318 182145:90-99)
// ═══════════════════════════════════════════════════════════════════════════

describe('Node 9 — submitTopUp', () => {
  // Memo line 90: "the four dollars" — amount field.
  it('passes amount in dollars (cents/100)', async () => {
    await runWininDepositGraph({
      candidate:    validCandidate,             // amount_cents = 400
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(fillTopUpForm).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ amount: 4 }),
    );
  });

  // Memo line 91: "the actual movies" (= ATH-Móvil) — source field.
  it('passes the source string from the candidate verbatim', async () => {
    await runWininDepositGraph({
      candidate:    { ...validCandidate, source: 'ATH-Móvil' },
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(fillTopUpForm).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ source: 'ATH-Móvil' }),
    );
  });

  // Memo line 92: "the date, which was today" — date in PR timezone.
  it('passes today\'s date in America/Puerto_Rico timezone', async () => {
    await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    const [_page, fields] = (fillTopUpForm as Mock).mock.calls[0];
    // Date must be a string in IWCS's expected format (verify on first run).
    // For now: assert it's not empty and not literally 'today'.
    expect(fields.date).toBeTruthy();
    expect(fields.date).not.toBe('today');
  });

  // Memo lines 95-96: "deal approved. That's my, that's my nickname."
  // The operator memo MUST be the bot's assigned nickname (env), passed
  // VERBATIM with no transformation.
  it('passes operatorMemo verbatim to the form (no transformation)', async () => {
    await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: 'bot-approved-1',
      user:         validUser,
    });
    expect(fillTopUpForm).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ operatorMemo: 'bot-approved-1' }),
    );
  });

  it('refuses with submit_failed if the Adjust account click does not register', async () => {
    (submitTopUp as Mock).mockResolvedValue({ ok: false, error: 'no response' });
    const result = await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('submit_failed');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// NODE 10 — readLedgerRef
// ═══════════════════════════════════════════════════════════════════════════

describe('Node 10 — readLedgerRef', () => {
  it('refuses with ledger_ref_missing if no ref can be read', async () => {
    (readLedgerRef as Mock).mockResolvedValue(null);
    const result = await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('ledger_ref_missing');
  });

  it('records the ledger ref in the final result on success', async () => {
    (readLedgerRef as Mock).mockResolvedValue('LEDGER-XYZ-789');
    const result = await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('saved');
    expect(result.ledgerRef).toBe('LEDGER-XYZ-789');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// NODE 11 — verifyBalanceDelta (strict-zero, no auto-rollback)
// ═══════════════════════════════════════════════════════════════════════════
//
// Architecture.md §3.F idempotency check: "post-submit, re-read customer
// balance and compare delta to expected amount. If delta != amount → flag
// as suspect, do not emit success."
//
// Strict-zero rule (architecture.md §1): tolerance is ±$0.005. Unlike
// CAO, IWCS has no un-top-up operation — `balance_drift` writes a failed
// audit row and flags the operator. The customer's balance is now wrong.

describe('Node 11 — verifyBalanceDelta', () => {
  it('passes when balance delta equals amount within $0.005', async () => {
    (readBalanceStable as Mock)
      .mockReset()
      .mockResolvedValueOnce({ balance: 100,   reads: [100, 100] })
      .mockResolvedValueOnce({ balance: 104,   reads: [104, 104] });
    const result = await runWininDepositGraph({
      candidate:    { ...validCandidate, amount_cents: 400 },
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('saved');
    expect(result.reasonCode).toBe('saved');
  });

  it('refuses with balance_drift when delta differs by 1 cent (strict-zero, no tolerance bands)', async () => {
    (readBalanceStable as Mock)
      .mockReset()
      .mockResolvedValueOnce({ balance: 100,    reads: [100, 100] })
      .mockResolvedValueOnce({ balance: 103.99, reads: [103.99, 103.99] });
    const result = await runWininDepositGraph({
      candidate:    { ...validCandidate, amount_cents: 400 },
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('balance_drift');
    expect(result.reason).toContain('3.99');
    expect(result.reason).toContain('4.00');
  });

  // Critical: no auto-rollback exists. The audit row must be marked
  // 'failed' and the operator must be flagged. IWCS has no un-top-up API.
  it('does NOT attempt any rollback on balance_drift (operator alert only)', async () => {
    (readBalanceStable as Mock)
      .mockReset()
      .mockResolvedValueOnce({ balance: 100, reads: [100, 100] })
      .mockResolvedValueOnce({ balance: 108, reads: [108, 108] });
    const result = await runWininDepositGraph({
      candidate:    { ...validCandidate, amount_cents: 400 },
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('balance_drift');
    // The reason must surface that the customer balance is now wrong and
    // a human must intervene — no automated reversal is attempted.
    expect(result.reason).toMatch(/operator|manual|reconcile/i);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// NODE 12 — completeAudit (V1 reasonCode + V2 retry-and-escalate)
// ═══════════════════════════════════════════════════════════════════════════
//
// Mirrors the CAO 4cba771 pattern shipped today: persist structured
// reasonCode; retry transient Mongo failures 3× with backoff; if all
// retries fail on a 'saved' run, flip outcome to 'failed' with
// reasonCode='audit_persist_failed' (chain-of-custody guarantee).

describe('Node 12 — completeAudit', () => {
  it('writes the structured reasonCode + errorMessage to the audit row', async () => {
    await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(completeDepositAttempt).toHaveBeenCalledWith(
      'audit-id-1',
      'saved',
      'saved',           // reasonCode
      null,              // errorMessage (null on success)
      expect.anything(), // ledgerRef / metadata
    );
  });

  it('retries Mongo write 3× before escalating on transient failure', async () => {
    (completeDepositAttempt as Mock)
      .mockRejectedValueOnce(new Error('mongo timeout 1'))
      .mockRejectedValueOnce(new Error('mongo timeout 2'))
      .mockResolvedValueOnce(undefined);

    const result = await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(completeDepositAttempt).toHaveBeenCalledTimes(3);
    expect(result.outcome).toBe('saved');
  });

  // V2 critical path: IWCS already credited the customer, but Mongo is
  // permanently down. We MUST flip outcome to 'failed' with the
  // 'audit_persist_failed' code — the customer's balance is now $X
  // higher with no audit trail. The reason must warn the operator NOT
  // to re-process this deposit.
  it('flips outcome to audit_persist_failed if all 3 Mongo retries fail on a saved run', async () => {
    (completeDepositAttempt as Mock).mockRejectedValue(new Error('mongo down'));

    const result = await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(completeDepositAttempt).toHaveBeenCalledTimes(3);
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('audit_persist_failed');
    expect(result.reason).toContain('DO NOT re-process');
    expect(result.reason).toContain('IWCS balance may already reflect');
    expect(result.reason).toContain('mongo down');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// END-TO-END — happy path walks all 12 nodes
// ═══════════════════════════════════════════════════════════════════════════

describe('End-to-end happy path', () => {
  // The canonical demo: Jose Rodriguez, $4, ATH-Móvil, today, 1:27 PM,
  // bot-assigned operator nickname. All nodes pass, balance delta
  // verifies, audit row written with reasonCode='saved'.
  it('SCENARIO: $4 ATH-Móvil deposit completes end-to-end (mirrors memo 20260318 182145:83-101)', async () => {
    const result = await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });

    expect(result.outcome).toBe('saved');
    expect(result.reasonCode).toBe('saved');
    expect(result.ledgerRef).toBe('LEDGER-XYZ-789');

    // Verify every node ran exactly once in the correct order.
    expect(recordDepositAttempt).toHaveBeenCalledOnce();
    expect(connectVpn).toHaveBeenCalledOnce();
    expect(launchCitrix).toHaveBeenCalledOnce();
    expect(launchIwcs).toHaveBeenCalledOnce();
    expect(findCustomerByPhone).toHaveBeenCalledOnce();
    expect(navigateAdjustFunds).toHaveBeenCalledOnce();
    expect(openTopUpForm).toHaveBeenCalledOnce();
    expect(fillTopUpForm).toHaveBeenCalledOnce();
    expect(submitTopUp).toHaveBeenCalledOnce();
    expect(readLedgerRef).toHaveBeenCalledOnce();
    expect(readBalanceStable).toHaveBeenCalledTimes(2);   // before + after (Mitigation 3)
    expect(acquireCustomerLock).toHaveBeenCalledOnce();    // Mitigation 2 — lock acquired
    expect(releaseCustomerLock).toHaveBeenCalledOnce();    // Mitigation 2 — lock released
    expect(completeDepositAttempt).toHaveBeenCalledOnce();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// HARDENING MITIGATIONS — one test per mitigation, each backed by a
// logical proof in `docs/winin-hardening-proofs.md`.
// ═══════════════════════════════════════════════════════════════════════════

describe('Mitigation 1 — deposit amount cap (WININ_MAX_DEPOSIT_CENTS)', () => {
  // Proof: ∀ candidate where amount_cents > cap, runGate refuses BEFORE
  // recordAuditPending — no audit row, no driver call, no IWCS state.
  it('refuses with amount_over_cap when amount > cap', async () => {
    process.env.WININ_MAX_DEPOSIT_CENTS = '500';   // $5 cap
    const result = await runWininDepositGraph({
      candidate:    { ...validCandidate, amount_cents: 600 },   // $6
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe<WininDepositReason>('amount_over_cap');
    expect(result.reason).toContain('$6.00');
    expect(result.reason).toContain('$5.00');
    // Pre-action refusal: NO audit row, NO driver touched
    expect(recordDepositAttempt).not.toHaveBeenCalled();
    expect(connectVpn).not.toHaveBeenCalled();
  });

  it('passes when amount ≤ cap', async () => {
    process.env.WININ_MAX_DEPOSIT_CENTS = '500';   // $5 cap
    (readBalanceStable as Mock)
      .mockReset()
      .mockResolvedValueOnce({ balance: 0, reads: [0, 0] })
      .mockResolvedValueOnce({ balance: 5, reads: [5, 5] });
    const result = await runWininDepositGraph({
      candidate:    { ...validCandidate, amount_cents: 500 },   // exactly $5
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('saved');
  });

  it('passes any amount when cap is unset (default behavior preserved)', async () => {
    // env intentionally not set
    (readBalanceStable as Mock)
      .mockReset()
      .mockResolvedValueOnce({ balance: 0,     reads: [0, 0] })
      .mockResolvedValueOnce({ balance: 10000, reads: [10000, 10000] });
    const result = await runWininDepositGraph({
      candidate:    { ...validCandidate, amount_cents: 1_000_000 },  // $10,000
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('saved');
  });
});

describe('Mitigation 2 — per-customer Mongo lock', () => {
  // Proof: when acquireCustomerLock returns false, the graph refuses
  // with concurrent_customer_run BEFORE connectVpn fires. The audit
  // row records the refusal so operators can see the contention.
  it('refuses with concurrent_customer_run when lock acquisition fails', async () => {
    (acquireCustomerLock as Mock).mockResolvedValue(false);
    const result = await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe<WininDepositReason>('concurrent_customer_run');
    // Audit row IS written (the refusal is logged) but no IWCS touched
    expect(recordDepositAttempt).toHaveBeenCalledOnce();
    expect(connectVpn).not.toHaveBeenCalled();
  });

  // Proof: completeAudit releases the lock unconditionally on terminal
  // states, so an in-flight crash doesn't permanently block the customer.
  it('releases the lock on successful completion', async () => {
    await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(releaseCustomerLock).toHaveBeenCalledOnce();
    const [phone, runId] = (releaseCustomerLock as Mock).mock.calls[0];
    expect(phone).toBe(validCandidate.customer_phone);
    expect(runId).toBeTruthy();                     // a real UUID, not null
  });

  it('releases the lock even on a failure path (e.g., vpn_failed)', async () => {
    (connectVpn as Mock).mockResolvedValue({ ok: false, error: 'fortigate down' });
    const result = await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.reasonCode).toBe('vpn_failed');
    expect(releaseCustomerLock).toHaveBeenCalledOnce();
  });
});

describe('Mitigation 3 — stable balance read (readBalanceStable)', () => {
  // Proof: when the two reads disagree, the graph refuses with
  // balance_read_unstable rather than computing a delta from stale data.
  // No false balance_drift, no wrong customer-balance report.
  it('refuses with balance_read_unstable when pre-submit reads disagree', async () => {
    (readBalanceStable as Mock)
      .mockReset()
      .mockResolvedValueOnce({ balance: null, reads: [100, 104] });
    const result = await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe<WininDepositReason>('balance_read_unstable');
    // Reads visible in error message for operator console diagnostics
    expect(result.reason).toContain('100');
    expect(result.reason).toContain('104');
    expect(navigateAdjustFunds).not.toHaveBeenCalled();
  });

  it('refuses with balance_read_unstable when post-submit reads disagree', async () => {
    (readBalanceStable as Mock)
      .mockReset()
      .mockResolvedValueOnce({ balance: 0, reads: [0, 0] })
      .mockResolvedValueOnce({ balance: null, reads: [4, 8] });
    const result = await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('balance_read_unstable');
    // Critical: submit DID happen, so IWCS state IS affected — reason
    // must guide operator to verify directly
    expect(result.reason).toContain('IWCS state is uncertain');
  });
});

describe('Mitigation 4 — multiple-match phone lookup', () => {
  // Proof: when findCustomerByPhone returns >1 record, graph refuses
  // with multiple_matches rather than auto-picking. Prevents crediting
  // the wrong customer on shared-phone / family-account edge cases.
  it('refuses with multiple_matches when lookup returns 2 records', async () => {
    (findCustomerByPhone as Mock).mockResolvedValue([
      { name: 'Jose Rodriguez',     phone: '939-555-1234', balance: 0 },
      { name: 'Maria Rodriguez',    phone: '939-555-1234', balance: 50 },
    ]);
    const result = await runWininDepositGraph({
      candidate:    validCandidate,
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe<WininDepositReason>('multiple_matches');
    expect(result.reason).toContain('Jose Rodriguez');
    expect(result.reason).toContain('Maria Rodriguez');
    expect(result.reason).toContain('disambiguate');
    expect(navigateAdjustFunds).not.toHaveBeenCalled();
  });
});

describe('Mitigation 7 — configurable strict-zero epsilon', () => {
  // Proof: epsilon is read from env at call time, defaulting to 0.005.
  // Setting a wider epsilon allows real-world rounding tolerance without
  // a code change.
  it('passes a $0.01 drift when WININ_STRICT_ZERO_EPSILON=0.05', async () => {
    process.env.WININ_STRICT_ZERO_EPSILON = '0.05';
    (readBalanceStable as Mock)
      .mockReset()
      .mockResolvedValueOnce({ balance: 0,    reads: [0, 0] })
      .mockResolvedValueOnce({ balance: 3.99, reads: [3.99, 3.99] });
    const result = await runWininDepositGraph({
      candidate:    { ...validCandidate, amount_cents: 400 },
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('saved');
  });

  it('default ($0.005) refuses the same $0.01 drift', async () => {
    // env intentionally not set → default 0.005
    (readBalanceStable as Mock)
      .mockReset()
      .mockResolvedValueOnce({ balance: 0,    reads: [0, 0] })
      .mockResolvedValueOnce({ balance: 3.99, reads: [3.99, 3.99] });
    const result = await runWininDepositGraph({
      candidate:    { ...validCandidate, amount_cents: 400 },
      operatorMemo: validOperatorMemo,
      user:         validUser,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('balance_drift');
  });
});
