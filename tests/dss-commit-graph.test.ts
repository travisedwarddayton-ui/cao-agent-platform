// Tests for the LangGraph DSS commit path.
//
// The graph is the single source of truth for the daily-close workflow.
// These tests drive every branch of every node by mocking the external
// dependencies (isApprovable, audit store, vision agents, R365 grid scrape,
// probeUnapprove) and asserting that:
//
//   1. The final outcome is one of {'saved', 'failed'}
//   2. The reasonCode matches the canonical taxonomy
//   3. The audit event is closed with the matching status (saved/failed)
//   4. Subsequent nodes are NOT called when an earlier node terminates
//
// We test through runDSSCommitGraph (the only public entry point) rather
// than reaching into private nodes. This way the tests exercise reachable
// behavior, not implementation detail.

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── Mock all external dependencies BEFORE importing the graph ──────────────
// vi.mock hoists, so order doesn't matter, but keeping it at top is clear.

vi.mock('../src/reconciliation/approval-gates.js', async () => {
  const actual = await vi.importActual<typeof import('../src/reconciliation/approval-gates.js')>(
    '../src/reconciliation/approval-gates.js',
  );
  return {
    ...actual,
    isApprovable:    vi.fn(),
    diffAccounting:  vi.fn(),
  };
});

vi.mock('../src/reconciliation/audit_store.js', () => ({
  recordApprovalAttempt:     vi.fn(),
  completeApprovalAttempt:   vi.fn(),
}));

vi.mock('../src/reconciliation/vision-approve-agent.js', () => ({
  runVisionTypeDeposit:  vi.fn(),
  runVisionApprove:      vi.fn(),
}));

vi.mock('../src/reconciliation/dss-workflow.js', () => ({
  fetchDSSStatusMap:     vi.fn(),
  dismissBlockingModals: vi.fn().mockResolvedValue([]),
  probeUnapprove:        vi.fn(),
  // 2026-05-13: new quality-gate primitive used by snapshot_pre / _post.
  captureJournalLines:   vi.fn(),
}));

// 2026-05-13 (later same day): commit-graph mirrors the post-approve grid
// state into bakery_*_r365 so the dashboard sees the row as Approved
// immediately, rather than waiting up to 60 min for the next poller scrape.
// Stub the collection accessor so tests don't reach for a real Mongo connection.
vi.mock('../src/bakery/r365_store.js', () => ({
  r365Col: vi.fn().mockResolvedValue({
    updateOne: vi.fn().mockResolvedValue({ matchedCount: 1, modifiedCount: 1 }),
  }),
}));

// ─── Imports come AFTER vi.mock ──────────────────────────────────────────────
import { runDSSCommitGraph, type CommitGraphInput } from '../src/reconciliation/dss-commit-graph.js';
import { isApprovable, diffAccounting, type AccountingDiagnostics } from '../src/reconciliation/approval-gates.js';
import { recordApprovalAttempt, completeApprovalAttempt } from '../src/reconciliation/audit_store.js';
import { runVisionTypeDeposit, runVisionApprove } from '../src/reconciliation/vision-approve-agent.js';
import { fetchDSSStatusMap, probeUnapprove, captureJournalLines } from '../src/reconciliation/dss-workflow.js';

// ─── Test fixtures ──────────────────────────────────────────────────────────

// Diagnostics are stored in dollars (the codebase's `cents()` helper is a
// misnomer — it rounds to 2 decimals but returns dollars, not integer cents).
// Verified by the verifyGrid node comparing diagnostics.fullDayDeposit
// directly against the grid's totalDeposit (which is in dollars).
const passDiagnostics: AccountingDiagnostics = {
  r365NetSales:           2127.72,
  r365Deposit:            null,             // not yet entered
  r365OverShort:          null,             // captured from grid scrape
  r365ApprovalStatus:     'Unapproved',
  r365TransactionId:      'tx-bird-road-7',
  r365ValidationMessage:  null,
  journalDebit:           3018.01,
  journalCredit:          3018.01,
  journalVariance:        0,
  toastNetSales:          2127.72,
  toastFullDayCashPay:    319.13,
  toastNonCashPayments:   0,
  toastTax:               0,
  toastEntryAdjustments:  0,
  nonCashNet:             0,
  fullDayDeposit:         319.13,           // cash + adjustments
  netVarianceR365vsToast: 0,
  coherenceVariance:      0,
};

/** A minimal Playwright Page stub. The graph calls .goto, .waitForTimeout,
 *  and .frames — provide just enough to not crash. */
function makeFakePage() {
  const frame = { url: () => 'https://r365.example/DailySalesSummary/X' };
  return {
    goto:            vi.fn().mockResolvedValue(undefined),
    waitForTimeout:  vi.fn().mockResolvedValue(undefined),
    frames:          () => [frame],
    keyboard:        { press: vi.fn() },
    locator:         () => ({ first: () => ({ isVisible: vi.fn().mockResolvedValue(false) }) }),
  } as any;
}

const fakeSink = {
  capture: vi.fn().mockResolvedValue('s3://fake/screenshot'),
} as any;

const baseInput: CommitGraphInput = {
  date:                '2026-05-07',
  location:            'Bird Road',
  formUrl:             'https://r365.example/DailySalesSummary/X',
  user:                { userId: 'u1', name: 'Test User', email: 'u1@example.com' },
  page:                makeFakePage(),
  sink:                fakeSink,
  previewedAccounting: null,
  source:              'per-row',
  bulkBatchId:         null,
  bulkBatchSize:       1,
};

// Set up reasonable defaults for every test; individual tests override.
beforeEach(() => {
  vi.clearAllMocks();

  vi.mocked(isApprovable).mockResolvedValue({
    ok:           true,
    reasonCode:   'pass',
    diagnostics:  passDiagnostics,
  });
  vi.mocked(diffAccounting).mockReturnValue([]);
  vi.mocked(recordApprovalAttempt).mockResolvedValue('audit-event-1');
  vi.mocked(completeApprovalAttempt).mockResolvedValue();
  vi.mocked(runVisionTypeDeposit).mockResolvedValue({
    status: 'success', reason: null, steps: [], inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, durationMs: 100,
  } as any);
  vi.mocked(runVisionApprove).mockResolvedValue({
    status: 'success', reason: null, steps: [], inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, durationMs: 100,
  } as any);
  vi.mocked(fetchDSSStatusMap).mockResolvedValue(new Map([
    ['Bird Road', { approvalStatus: 'Approved', totalDeposit: 319.13, overShort: 0 } as any],
  ]));
  vi.mocked(probeUnapprove).mockResolvedValue({ verdict: 'UNAPPROVED' });

  // Default snapshot mocks for the new quality-gate nodes:
  // pre-state is unapproved with an Over/Short line absorbing the cash;
  // post-state is approved with the same cash moved to a Deposit 1 line.
  // Individual tests override these to simulate violation scenarios.
  const passLines_pre = [
    { debit: 0,      credit: 2698.88, account: '41000', comment: null },
    { debit: 2379.75, credit: 0,      account: '14200', comment: 'Credit Card' },
    { debit: 319.13,  credit: 0,      account: '47000', comment: 'Over / Short' },
  ];
  const passLines_post = [
    { debit: 0,      credit: 2698.88, account: '41000', comment: null },
    { debit: 2379.75, credit: 0,      account: '14200', comment: 'Credit Card' },
    { debit: 319.13,  credit: 0,      account: '14200', comment: 'Deposit 1' },
  ];
  let snapshotCallCount = 0;
  vi.mocked(captureJournalLines).mockImplementation(async () => {
    snapshotCallCount += 1;
    const lines = snapshotCallCount === 1 ? passLines_pre : passLines_post;
    const totalDebit  = Math.round(lines.reduce((a, l) => a + l.debit,  0) * 100) / 100;
    const totalCredit = Math.round(lines.reduce((a, l) => a + l.credit, 0) * 100) / 100;
    return { totalDebit, totalCredit, lines, error: null } as any;
  });

  // fetchDSSStatusMap is called 3× (snapshot_pre + verify_grid + snapshot_post).
  // Default: Unapproved on call #1 (so snapshot_pre's already_approved
  // precondition lets us through), Approved+matching on later calls.
  let statusCallCount = 0;
  vi.mocked(fetchDSSStatusMap).mockImplementation(async () => {
    statusCallCount += 1;
    if (statusCallCount === 1) {
      return new Map([
        ['Bird Road', { approvalStatus: 'Unapproved', totalDeposit: 0, overShort: -319.13 } as any],
      ]);
    }
    return new Map([
      ['Bird Road', { approvalStatus: 'Approved', totalDeposit: 319.13, overShort: 0 } as any],
    ]);
  });
});

/**
 * Test helper for verifyGrid / autoUnapprove tests: configure what the grid
 * looks like on call #2 (verify_grid) and #3 (snapshot_post) while keeping
 * call #1 (snapshot_pre) Unapproved so the new precondition lets execution
 * proceed. Without this helper each test was overriding the stateful default
 * with a flat mockResolvedValue, which made snapshot_pre see "Approved" and
 * (correctly) refuse with reasonCode=already_approved before any of the
 * code under test could run.
 */
function mockGridAfterTyping(rowAfter: { approvalStatus: string; totalDeposit: number | null; overShort: number | null }): void {
  let n = 0;
  vi.mocked(fetchDSSStatusMap).mockReset();
  vi.mocked(fetchDSSStatusMap).mockImplementation(async () => {
    n += 1;
    if (n === 1) {
      return new Map([
        ['Bird Road', { approvalStatus: 'Unapproved', totalDeposit: 0, overShort: -319.13 } as any],
      ]);
    }
    return new Map([['Bird Road', rowAfter as any]]);
  });
}

// ─── runGate node ────────────────────────────────────────────────────────────

describe('runGate (isApprovable wrapper)', () => {
  it('terminates with reasonCode=net_mismatch when sources disagree on net sales', async () => {
    vi.mocked(isApprovable).mockResolvedValue({
      ok: false,
      reasonCode: 'net_mismatch',
      reason: 'Toast $2,500.00 ≠ R365 $2,127.72',
      diagnostics: { ...passDiagnostics, netVarianceR365vsToast: -37228 },
    });

    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('net_mismatch');
    expect(result.reason).toContain('net_mismatch');
    // Subsequent nodes never ran
    expect(recordApprovalAttempt).not.toHaveBeenCalled();
    expect(runVisionTypeDeposit).not.toHaveBeenCalled();
    expect(runVisionApprove).not.toHaveBeenCalled();
  });

  it('terminates with reasonCode=journal_unbalanced when D ≠ C', async () => {
    vi.mocked(isApprovable).mockResolvedValue({
      ok: false,
      reasonCode: 'journal_unbalanced',
      reason: 'D $4,061.89 ≠ C $4,021.32',
      diagnostics: { ...passDiagnostics, journalDebit: 406189, journalCredit: 402132, journalVariance: 4057 },
    });

    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('journal_unbalanced');
    expect(runVisionTypeDeposit).not.toHaveBeenCalled();
  });

  it('terminates with reasonCode=expected_cash_disagreement when Toast and R365 disagree on expected cash (Carlos walkthrough Islamorada 4/3/2026 pattern)', async () => {
    // Faithful reproduction of Frame 9 from the 2026-04-09 walkthrough:
    //   R365 totalDeposit = 0, overShort = -449.89 → implies expectedCash = 449.89
    //   Toast Expected Deposit = 445.65
    //   Predicted post-typing overShort = 445.65 - 449.89 = -4.24 ≠ 0 → refuse
    vi.mocked(isApprovable).mockResolvedValue({
      ok: false,
      reasonCode: 'expected_cash_disagreement',
      reason: 'Toast Expected Deposit $445.65 disagrees with R365\'s implied expected cash $449.89 — typing would leave overShort = −$4.24',
      diagnostics: {
        ...passDiagnostics,
        r365Deposit:    0,
        r365OverShort:  -449.89,
        fullDayDeposit: 445.65,
      },
    });

    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('expected_cash_disagreement');
    expect(result.reason).toContain('445.65');
    // Critical: graph aborts at runGate — no Playwright vision agents fire.
    expect(recordApprovalAttempt).not.toHaveBeenCalled();
    expect(runVisionTypeDeposit).not.toHaveBeenCalled();
    expect(runVisionApprove).not.toHaveBeenCalled();
    expect(probeUnapprove).not.toHaveBeenCalled();
  });

  it('terminates with reasonCode=broken_form when R365 invalidated the row', async () => {
    vi.mocked(isApprovable).mockResolvedValue({
      ok: false,
      reasonCode: 'broken_form',
      reason: 'transactionId is null',
      diagnostics: { ...passDiagnostics, r365TransactionId: null },
    });

    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('broken_form');
  });

  it('continues to subsequent nodes when isApprovable returns ok=true', async () => {
    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(result.outcome).toBe('saved');
    expect(recordApprovalAttempt).toHaveBeenCalledOnce();
    expect(runVisionTypeDeposit).toHaveBeenCalledOnce();
    expect(runVisionApprove).toHaveBeenCalledOnce();
  });
});

// ─── diffAgainstPreview node ─────────────────────────────────────────────────

describe('diffAgainstPreview', () => {
  it('skips drift detection when previewedAccounting is null (single-click flow)', async () => {
    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage(), previewedAccounting: null });

    expect(diffAccounting).not.toHaveBeenCalled();
    expect(result.outcome).toBe('saved');
  });

  it('terminates with reasonCode=snapshot_drift when preview accounting differs', async () => {
    vi.mocked(diffAccounting).mockReturnValue([
      { field: 'r365NetSales' as any, preview: 212772, commit: 213000 },
    ]);

    const result = await runDSSCommitGraph({
      ...baseInput,
      page: makeFakePage(),
      previewedAccounting: passDiagnostics,
    });

    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('snapshot_drift');
    expect(recordApprovalAttempt).not.toHaveBeenCalled();
  });

  it('continues when preview accounting matches commit accounting', async () => {
    vi.mocked(diffAccounting).mockReturnValue([]);

    const result = await runDSSCommitGraph({
      ...baseInput,
      page: makeFakePage(),
      previewedAccounting: passDiagnostics,
    });

    expect(result.outcome).toBe('saved');
  });
});

// ─── recordAuditPending node ─────────────────────────────────────────────────

describe('recordAuditPending', () => {
  it('terminates with reasonCode=audit_pending_failed when Mongo write throws', async () => {
    vi.mocked(recordApprovalAttempt).mockRejectedValue(new Error('mongo down'));

    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('audit_pending_failed');
    expect(runVisionTypeDeposit).not.toHaveBeenCalled();
  });

  it('passes the gate-computed expectedDeposit to the audit row', async () => {
    await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(recordApprovalAttempt).toHaveBeenCalledOnce();
    const arg = vi.mocked(recordApprovalAttempt).mock.calls[0][0];
    expect(arg.depositAmount).toBe(319.13);   // matches passDiagnostics.fullDayDeposit
    expect(arg.location).toBe('Bird Road');
    expect(arg.date).toBe('2026-05-07');
  });
});

// ─── snapshotPre precondition (Travis 2026-05-13) ─────────────────────────
//
// Between run_gate (which passes Toast↔R365 + journal balance + expected-cash
// checks) and the first mutation (type_deposit), R365 state can change:
//   (a) double-click race in the dashboard
//   (b) another operator approves the same row in a parallel session
//   (c) Mongo was stale; row was already Approved when the gate ran
// snapshotPre re-reads R365's live grid and refuses with already_approved
// if the row is no longer Unapproved. No auto_unapprove follow-up — nothing
// was mutated.
describe('snapshotPre — precondition: row must still be Unapproved', () => {
  it('refuses with reasonCode=already_approved when R365 grid shows the row Approved before typing', async () => {
    // Override the stateful default: this time fetchDSSStatusMap returns
    // Approved on the FIRST call (snapshot_pre). Simulates a race where R365
    // flipped between run_gate and snapshot_pre.
    vi.mocked(fetchDSSStatusMap).mockReset();
    vi.mocked(fetchDSSStatusMap).mockResolvedValue(
      new Map([
        ['Bird Road', { approvalStatus: 'Approved', totalDeposit: 319.13, overShort: 0 } as any],
      ]),
    );

    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('already_approved');
    expect(result.reason).toMatch(/already shows this row Approved/i);
    // Critical: vision agents must NOT have been invoked — no mutation.
    expect(runVisionTypeDeposit).not.toHaveBeenCalled();
    expect(runVisionApprove).not.toHaveBeenCalled();
  });

  it('proceeds to type_deposit when the row is still Unapproved (happy path unchanged)', async () => {
    // Default beforeEach gives Unapproved on call #1. typeDeposit should run.
    vi.mocked(runVisionTypeDeposit).mockResolvedValue({
      status: 'success', reason: 'typed', steps: ['typed 319.13'],
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, durationMs: 100,
    } as any);
    vi.mocked(runVisionApprove).mockResolvedValue({
      status: 'approved', reason: 'clicked', steps: ['approved'],
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, durationMs: 100,
    } as any);

    await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(runVisionTypeDeposit).toHaveBeenCalled();
  });
});

// ─── typeDeposit node ────────────────────────────────────────────────────────

describe('typeDeposit', () => {
  it('terminates with reasonCode=type_deposit_failed when vision agent fails', async () => {
    vi.mocked(runVisionTypeDeposit).mockResolvedValue({
      status: 'failed', reason: 'could not locate Deposit1 field', steps: [],
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, durationMs: 100,
    } as any);

    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('type_deposit_failed');
    expect(runVisionApprove).not.toHaveBeenCalled();
  });

  it('continues when typing succeeds', async () => {
    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(result.outcome).toBe('saved');
    expect(runVisionTypeDeposit).toHaveBeenCalledOnce();
    expect(runVisionApprove).toHaveBeenCalledOnce();
  });
});

// ─── visionApprove node ──────────────────────────────────────────────────────

describe('visionApprove', () => {
  it('terminates with reasonCode=vision_approve_failed when click fails', async () => {
    vi.mocked(runVisionApprove).mockResolvedValue({
      status: 'failed', reason: 'approve button not found', steps: [],
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, durationMs: 100,
    } as any);

    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('vision_approve_failed');
    // 2026-05-13: snapshot_pre runs before type_deposit so fetchDSSStatusMap
    // is called once (by snapshot_pre) even when vision_approve fails.
    // verifyGrid and snapshot_post don't run.
    expect(fetchDSSStatusMap).toHaveBeenCalledTimes(1);
  });
});

// ─── verifyGrid node ─────────────────────────────────────────────────────────

describe('verifyGrid', () => {
  it('terminates saved when status=Approved AND totalDeposit matches AND overShort=0', async () => {
    mockGridAfterTyping({ approvalStatus: 'Approved', totalDeposit: 319.13, overShort: 0 });

    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(result.outcome).toBe('saved');
    expect(result.reasonCode).toBe('saved');
    expect(probeUnapprove).not.toHaveBeenCalled();
    expect(result.finalApprovalStatus).toBe('Approved');
  });

  it('terminates with reasonCode=grid_verify_mismatch when status did not flip to Approved', async () => {
    mockGridAfterTyping({ approvalStatus: 'Unapproved', totalDeposit: 319.13, overShort: 0 });

    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('grid_verify_mismatch');
    expect(probeUnapprove).not.toHaveBeenCalled();
  });

  it('routes to autoUnapprove when status=Approved but overShort ≠ 0 (real drawer issue)', async () => {
    mockGridAfterTyping({ approvalStatus: 'Approved', totalDeposit: 319.13, overShort: -20.03 });

    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('phantom_shortage_unapproved');
    expect(result.reason).toContain('overShort=$-20.03');
    expect(probeUnapprove).toHaveBeenCalledOnce();
  });

  it('routes to autoUnapprove when totalDeposit drifted from expected (typing did not propagate)', async () => {
    // expected was 319.13 (from passDiagnostics.fullDayDeposit), grid shows 0
    mockGridAfterTyping({ approvalStatus: 'Approved', totalDeposit: 0, overShort: 0 });

    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('phantom_shortage_unapproved');
    expect(result.reason).toContain('typing did not propagate');
    expect(probeUnapprove).toHaveBeenCalledOnce();
  });
});

// ─── autoUnapprove node ──────────────────────────────────────────────────────

describe('autoUnapprove', () => {
  it('reports phantom_shortage_unapproved when probeUnapprove succeeds', async () => {
    mockGridAfterTyping({ approvalStatus: 'Approved', totalDeposit: 319.13, overShort: -20.03 });
    vi.mocked(probeUnapprove).mockResolvedValue({ verdict: 'UNAPPROVED' });

    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(result.reasonCode).toBe('phantom_shortage_unapproved');
    expect(result.reason).toContain('Auto-unapproved to restore pre-commit state');
  });

  it('reports phantom_shortage_unapprove_failed when probeUnapprove returns non-UNAPPROVED verdict', async () => {
    mockGridAfterTyping({ approvalStatus: 'Approved', totalDeposit: 319.13, overShort: -20.03 });
    vi.mocked(probeUnapprove).mockResolvedValue({ verdict: 'STUCK' });

    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(result.reasonCode).toBe('phantom_shortage_unapprove_failed');
    expect(result.reason).toContain('Manual unapprove required');
  });

  it('reports phantom_shortage_unapprove_failed when probeUnapprove throws', async () => {
    mockGridAfterTyping({ approvalStatus: 'Approved', totalDeposit: 319.13, overShort: -20.03 });
    vi.mocked(probeUnapprove).mockRejectedValue(new Error('R365 unreachable'));

    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(result.reasonCode).toBe('phantom_shortage_unapprove_failed');
    expect(result.reason).toContain('R365 unreachable');
  });
});

// ─── completeAudit node ──────────────────────────────────────────────────────

describe('completeAudit (terminal node — every path reaches it)', () => {
  it('writes "saved" + reasonCode="saved" + errorMessage=null on the happy path', async () => {
    await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(completeApprovalAttempt).toHaveBeenCalledOnce();
    expect(completeApprovalAttempt).toHaveBeenCalledWith('audit-event-1', 'saved', 'saved', null);
  });

  it('writes "failed" with the structured reasonCode + human errorMessage when a downstream node fails', async () => {
    vi.mocked(runVisionTypeDeposit).mockResolvedValue({
      status: 'failed', reason: 'could not locate field', steps: [],
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, durationMs: 0,
    } as any);

    await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(completeApprovalAttempt).toHaveBeenCalledOnce();
    const [eventId, status, reasonCode, errorMsg] = vi.mocked(completeApprovalAttempt).mock.calls[0];
    expect(eventId).toBe('audit-event-1');
    expect(status).toBe('failed');
    expect(reasonCode).toBe('type_deposit_failed');
    expect(errorMsg).toContain('vision type-deposit failed');
  });

  it('skips audit completion when graph aborted BEFORE audit was opened', async () => {
    // Net mismatch fires at runGate, before recordAuditPending
    vi.mocked(isApprovable).mockResolvedValue({
      ok: false, reasonCode: 'net_mismatch', reason: 'sources disagree',
      diagnostics: passDiagnostics,
    });

    await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    // recordApprovalAttempt never ran, so completeApprovalAttempt has nothing to close
    expect(recordApprovalAttempt).not.toHaveBeenCalled();
    expect(completeApprovalAttempt).not.toHaveBeenCalled();
  });

  it('retries Mongo write 3× before giving up (transient failure recovery)', async () => {
    // First two attempts fail; third succeeds. Graph outcome must remain 'saved'.
    vi.mocked(completeApprovalAttempt)
      .mockRejectedValueOnce(new Error('mongo timeout 1'))
      .mockRejectedValueOnce(new Error('mongo timeout 2'))
      .mockResolvedValueOnce(undefined);

    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(completeApprovalAttempt).toHaveBeenCalledTimes(3);
    expect(result.outcome).toBe('saved');
    expect(result.reasonCode).toBe('saved');
  });

  it('flips outcome to "failed" + reasonCode="audit_persist_failed" when ALL 3 Mongo retries fail on a saved row', async () => {
    // R365 committed successfully (the graph reached the saved state), but
    // every audit-persist attempt throws. We must NOT report saved — that
    // would defeat the chain-of-custody guarantee.
    vi.mocked(completeApprovalAttempt).mockRejectedValue(new Error('mongo down'));

    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(completeApprovalAttempt).toHaveBeenCalledTimes(3);
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('audit_persist_failed');
    // The reason must warn the operator NOT to re-approve (R365 likely shows
    // Approved already; a retry would crash with "no transactions exist").
    expect(result.reason).toContain('DO NOT re-approve');
    expect(result.reason).toContain('R365 row may already be Approved');
    expect(result.reason).toContain('mongo down');
  });
});

// ─── End-to-end scenario tests ───────────────────────────────────────────────

describe('Full graph scenarios — end-to-end', () => {
  it('SCENARIO: clean row → typed deposit → approved → verified → saved', async () => {
    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(result.outcome).toBe('saved');
    expect(result.reasonCode).toBe('saved');
    expect(recordApprovalAttempt).toHaveBeenCalledOnce();
    expect(runVisionTypeDeposit).toHaveBeenCalledOnce();
    expect(runVisionApprove).toHaveBeenCalledOnce();
    // 2026-05-13: fetchDSSStatusMap is now called 3 times — by
    // snapshot_pre, verify_grid, and snapshot_post. captureJournalLines
    // called twice (pre + post). assert_invariants confirms the
    // cross-layer check passed.
    expect(fetchDSSStatusMap).toHaveBeenCalledTimes(3);
    expect(captureJournalLines).toHaveBeenCalledTimes(2);
    expect(probeUnapprove).not.toHaveBeenCalled();
    expect(completeApprovalAttempt).toHaveBeenCalledWith('audit-event-1', 'saved', 'saved', null);
  });

  it('SCENARIO: real drawer shortage → typing succeeds → verifyGrid catches overShort=−$20.03 → autoUnapprove → books restored', async () => {
    mockGridAfterTyping({ approvalStatus: 'Approved', totalDeposit: 319.13, overShort: -20.03 });

    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('phantom_shortage_unapproved');
    expect(result.reason).toContain('overShort=$-20.03');
    expect(result.reason).toContain('books are unchanged from before this commit');
    expect(probeUnapprove).toHaveBeenCalledOnce();
    expect(completeApprovalAttempt).toHaveBeenCalledWith(
      'audit-event-1',
      'failed',
      'phantom_shortage_unapproved',
      expect.stringContaining('overShort'),
    );
  });

  it('SCENARIO: net mismatch → graph aborts at runGate → no Playwright work → no audit row', async () => {
    vi.mocked(isApprovable).mockResolvedValue({
      ok: false, reasonCode: 'net_mismatch',
      reason: 'Toast $1,872.10 ≠ R365 $1,885.25 (Δ −$13.15)',
      diagnostics: passDiagnostics,
    });

    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('net_mismatch');
    expect(recordApprovalAttempt).not.toHaveBeenCalled();
    expect(runVisionTypeDeposit).not.toHaveBeenCalled();
    expect(runVisionApprove).not.toHaveBeenCalled();
    expect(fetchDSSStatusMap).not.toHaveBeenCalled();
    expect(probeUnapprove).not.toHaveBeenCalled();
  });

  it('SCENARIO: phantom deposit (typing did not propagate) → autoUnapprove walks back', async () => {
    // Vision agents claim success but the grid shows totalDeposit=0
    mockGridAfterTyping({ approvalStatus: 'Approved', totalDeposit: 0, overShort: 0 });

    const result = await runDSSCommitGraph({ ...baseInput, page: makeFakePage() });

    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('phantom_shortage_unapproved');
    expect(result.reason).toContain('typing did not propagate to journal');
    expect(probeUnapprove).toHaveBeenCalledOnce();
  });
});
