// End-to-end Uber reconciliation graph tests.
//
// All external dependencies (store-mapping, audit-store) are mocked.
// Drivers are the in-memory Simulated implementations from the production
// code — same fixtures as ship; same paths the live drivers will follow.
// This proves the graph wiring + node logic + routers + recovery paths
// without spinning up a browser or Mongo.

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../src/reconciliation/uber-store-mapping.js', () => ({
  lookupStoreTriple: vi.fn(),
}));
vi.mock('../src/reconciliation/uber-audit-store.js', () => ({
  recordUberReconAttempt:        vi.fn(),
  completeUberReconAttempt:      vi.fn(),
  getRecentLocationResiduals:    vi.fn(),
  getUberReconHistory:           vi.fn().mockResolvedValue([]),
}));
vi.mock('../src/reconciliation/uber-ledger.js', () => ({
  ensureLedgerRow:               vi.fn().mockResolvedValue({ _id: 'x', state: 'expected' }),
  transitionLedger:              vi.fn().mockResolvedValue({ ok: true, row: { _id: 'x', state: 'running' } }),
  getLedgerRow:                  vi.fn().mockResolvedValue(null),   // default: no row → gate proceeds
}));
vi.mock('../src/reconciliation/uber-r365-bd-cache.js', () => ({
  // Default: no cache, no existing BD found → gate_existing_bd_in_r365 proceeds.
  readR365BdCache:        vi.fn().mockResolvedValue({ scannedAt: new Date(), ageMs: 0, fresh: true, bds: [] }),
  findExistingBdForPeriod: vi.fn().mockResolvedValue(null),
  writeR365BdCache:        vi.fn().mockResolvedValue(undefined),
  invalidateR365BdCache:   vi.fn().mockResolvedValue(undefined),
  enrichRowsWithExistingBd: vi.fn(async (rows: any[]) => rows.map(r => ({ ...r, existingBdInR365: null }))),
  R365_BD_CACHE_TTL_MS:    600_000,
}));

import {
  runUberCommitGraph,
  runUberPlanPreview,
  type UberCommitGraphInput,
} from '../src/reconciliation/uber-commit-graph.js';
import {
  SimulatedUemDriver,
  NotImplementedUemDriver,
  DEFAULT_UEM_FIXTURES,
} from '../src/reconciliation/uber-uem-driver.js';
import {
  SimulatedR365BdDriver,
  DEFAULT_R365_FIXTURES,
} from '../src/reconciliation/uber-r365-bd-driver.js';
import { lookupStoreTriple } from '../src/reconciliation/uber-store-mapping.js';
import { transitionLedger as transitionLedgerMock } from '../src/reconciliation/uber-ledger.js';
import {
  recordUberReconAttempt,
  completeUberReconAttempt,
  getRecentLocationResiduals,
  getUberReconHistory,
} from '../src/reconciliation/uber-audit-store.js';
import { getLedgerRow } from '../src/reconciliation/uber-ledger.js';
import { findExistingBdForPeriod, readR365BdCache } from '../src/reconciliation/uber-r365-bd-cache.js';
import type { NodeEvent, StoreTriple } from '../src/reconciliation/uber-commit-types.js';
import type { ScreenshotSink } from '../src/reconciliation/vision-approve-agent.js';

const NOOP_SINK: ScreenshotSink = {
  async save() { return 'file:///dev/null'; },
};

const QUAIL_ROOST_TRIPLE: StoreTriple = {
  uemStoreId:          'quail-roost-uem-id',
  uemStoreName:        'CAO Bakery & Cafe (Quail Roost)',
  r365Location:        '21 - Quail Roost',
  r365CheckingAccount: '14033 - Quail Roost -1813',
  lastVerifiedAt:      new Date('2026-05-01'),
};

function baseInput(overrides: Partial<UberCommitGraphInput> = {}): UberCommitGraphInput {
  return {
    runId:           'test-run-' + Math.random().toString(36).slice(2, 10),
    locationCode:    '21 - Quail Roost',
    payPeriodStart:  '2026-05-04',
    payPeriodEnd:    '2026-05-10',
    user:            { userId: 'op-1', userName: 'Test Op', userEmail: 'op@example.com' },
    source:          'cron',
    uemDriver:       new SimulatedUemDriver(),
    r365Driver:      new SimulatedR365BdDriver(),
    sink:            NOOP_SINK,
    ...overrides,
  };
}

beforeEach(() => {
  // Reset call counts between tests; reapply the default mock behaviours.
  vi.mocked(lookupStoreTriple).mockReset()
    .mockResolvedValue({ triple: QUAIL_ROOST_TRIPLE, status: 'fresh' });
  vi.mocked(recordUberReconAttempt).mockReset()
    .mockResolvedValue('audit-event-id');
  vi.mocked(completeUberReconAttempt).mockReset()
    .mockResolvedValue();
  // Default: no historical residuals → sign-check skips with insufficient_history.
  vi.mocked(getRecentLocationResiduals).mockReset().mockResolvedValue([]);
  // Default: no audit history → gate_ledger_state proceeds (no prior approved
  // reconciliation for this row).
  vi.mocked(getUberReconHistory).mockReset().mockResolvedValue([]);
  // Default: no ledger row exists → gate_ledger_state proceeds with '(none)'.
  vi.mocked(getLedgerRow).mockReset().mockResolvedValue(null);
  delete process.env.UBER_DIFF_SIGN_HISTORY_N;
  delete process.env.UBER_DIFF_SIGN_MIN_MAGNITUDE;
});

// ─── Happy path ────────────────────────────────────────────────────────────

describe('runUberCommitGraph — Quail Roost canonical happy path', () => {
  it('approves the deposit and ties to Uber totalPayout', async () => {
    const events: NodeEvent[] = [];
    const result = await runUberCommitGraph(baseInput({
      onNodeEvent: e => events.push(e),
    }));
    expect(result.outcome).toBe('approved');
    expect(result.bdNumber).toBe('BD072305');
    expect(result.diffAmount).toBe(-1.88);
    expect(result.reasonCode).toBeNull();
    expect(recordUberReconAttempt).toHaveBeenCalledOnce();
    expect(completeUberReconAttempt).toHaveBeenCalledOnce();
    const completeCall = vi.mocked(completeUberReconAttempt).mock.calls[0][1];
    expect(completeCall.status).toBe('approved');
    expect(completeCall.outcome).toBe('approved');
    // Node trace — 18 nodes. Additions 2026-05-15:
    //   - gate_ledger_state           (refuse re-run vs already-approved/in-flight)
    //   - r365_login                  (drive R365 cred-login from inside the graph)
    //   - gate_existing_bd_in_r365    (R-UBER-7 invariant — check R365 itself)
    const nodeIds = events.filter(e => e.eventType === 'started').map(e => e.nodeId);
    expect(nodeIds).toEqual([
      'resolve_triple',
      'gate_ledger_state',
      'gate_period_boundary',
      'r365_login',
      'gate_existing_bd_in_r365',
      'fetch_uber_payout',
      'open_bd_and_fetch_undeposited',
      'compute_plan_estimate',
      'gate_diff_sign_drift',
      'audit_pending',
      'bd_fill_basics',
      'bd_enter_mapped_adjustments',
      'bd_compute_and_enter_diff_live',
      'bd_set_date_to_settlement',
      'verify_total_pre_approve',
      'drive_r365_approve',
      'verify_post_approve',
      'complete_audit',
    ]);
  });

  it('leaves the BD in Approved state with the correct adjustments, date set LAST', async () => {
    const driver = new SimulatedR365BdDriver();
    // Hook setDate to record when in the sequence it was called.
    const setDateCallOrder: number[] = [];
    let callIndex = 0;
    const originalSetDate    = driver.setDate.bind(driver);
    const originalAddAdj     = driver.addAdjustment.bind(driver);
    const originalTick       = driver.tickUndepositedRows.bind(driver);
    const originalSetAccount = driver.setCheckingAccount.bind(driver);

    driver.setCheckingAccount = async (args) => { callIndex += 1; return originalSetAccount(args); };
    driver.tickUndepositedRows = async (args) => { callIndex += 1; return originalTick(args); };
    driver.addAdjustment       = async (args) => { callIndex += 1; return originalAddAdj(args); };
    driver.setDate             = async (args) => { callIndex += 1; setDateCallOrder.push(callIndex); return originalSetDate(args); };

    await runUberCommitGraph(baseInput({ r365Driver: driver }));
    const state = driver.inspect()!;
    expect(state.bd.status).toBe('Approved');
    expect(state.checkingAccount).toBe('14033 - Quail Roost -1813');
    expect(state.location).toBe('21 - Quail Roost');
    expect(state.date).toBe('2026-05-12');
    expect(state.tickedRowIds.size).toBe(7);
    expect(state.adjustments).toHaveLength(5);
    expect(state.adjustments.map(a => a.sourceLine)).toEqual(['marketing','uberFees','noeAdj','mktFacTax','diff']);
    expect(state.bd.actualDepositTotal).toBeCloseTo(1718.87, 2);
    // High-fidelity assertion: setDate is called AFTER all 5 adjustments.
    // Carlos's SOP step 5: "Once the number ties to the net amount, change the date".
    // Frame 0195 confirms (date field mid-edit at the same moment Approve dropdown opens).
    expect(setDateCallOrder).toHaveLength(1);
    expect(setDateCallOrder[0]).toBeGreaterThan(5);  // at least 1 ticking + 5 adjustments before setDate
  });

  it('captures liveTotalBeforeDiff in the audit row (proves live-read code path)', async () => {
    // Direct proof that node 10 reads R365's running Deposit Total live
    // (not the abstract sum): the audit row records liveTotalBeforeDiff,
    // and only the live-read code path populates that field.
    await runUberCommitGraph(baseInput());
    const completeCall = vi.mocked(completeUberReconAttempt).mock.calls[0][1];
    expect(completeCall.plan).toMatchObject({
      diffAmount:          -1.88,
      liveTotalBeforeDiff: 1720.75,
    });
    const planActual = completeCall.plan as { adjustments: Array<{ sourceLine: string; amount: number }> };
    const diffRow = planActual.adjustments.find(a => a.sourceLine === 'diff');
    expect(diffRow).toBeDefined();
    expect(diffRow!.amount).toBe(-1.88);
  });
});

// ─── Gates and refusals ────────────────────────────────────────────────────

describe('runUberCommitGraph — pre-flight refusals (no R365 mutation)', () => {
  it('refuses when the store mapping is missing', async () => {
    vi.mocked(lookupStoreTriple).mockResolvedValue({ triple: null, status: 'missing' });
    const result = await runUberCommitGraph(baseInput());
    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('triple_missing');
    expect(recordUberReconAttempt).not.toHaveBeenCalled();
  });

  it('refuses when the store mapping is stale', async () => {
    vi.mocked(lookupStoreTriple).mockResolvedValue({ triple: null, status: 'stale' });
    const result = await runUberCommitGraph(baseInput());
    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('triple_missing');
  });

  it('refuses when payPeriodStart is not a Monday', async () => {
    const result = await runUberCommitGraph(baseInput({
      payPeriodStart: '2026-05-05',  // Tuesday
      payPeriodEnd:   '2026-05-11',
    }));
    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('bad_pay_period');
  });

  it('refuses when payPeriodEnd is not a Sunday', async () => {
    const result = await runUberCommitGraph(baseInput({
      payPeriodStart: '2026-05-04',
      payPeriodEnd:   '2026-05-11',  // Monday
    }));
    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('bad_pay_period');
  });

  it('refuses when UEM has no payout fixture for the requested period', async () => {
    const result = await runUberCommitGraph(baseInput({
      payPeriodStart: '2026-04-27',
      payPeriodEnd:   '2026-05-03',
    }));
    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('uem_no_payout_for_period');
  });
});

// (Soft-cap escalation tests removed 2026-05-15 — the /Diff magnitude cap
//  was dropped. Strict-zero on the deposit total + gate_diff_sign_drift
//  are the only gates on /Diff size now. See pattern_strict_zero_with_diff_residual.)

// ─── Strict-zero recovery paths ────────────────────────────────────────────

describe('runUberCommitGraph — strict-zero recovery', () => {
  it('routes to auto_unapprove when pre-approve deposit total drifts', async () => {
    // High-fidelity graph reads Deposit Total THREE times:
    //   read 1 = node 10 (live mid before /Diff)
    //   read 2 = node 12 (verify pre-approve, strict-zero gate #1)
    //   read 3 = node 14 (verify post-approve, strict-zero gate #2)
    // Drift only read #2 → catches the pre-approve gate.
    let readCount = 0;
    class WrongPreApproveDriver extends SimulatedR365BdDriver {
      async readDepositTotal(): Promise<number> {
        readCount += 1;
        if (readCount === 2) return 999.99;     // pre-approve verify reads garbage
        return super.readDepositTotal();
      }
    }
    const driver = new WrongPreApproveDriver();
    const result = await runUberCommitGraph(baseInput({ r365Driver: driver }));
    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('deposit_total_mismatch_pre_approve');
    expect(driver.inspect()!.bd.status).toBe('Unapproved');
  });

  it('routes to auto_unapprove when post-approve drift detected', async () => {
    // Simulate R365 silently mutating the row on approve (the 2026-05-07
    // regression that motivated this gate). The status-conditional drift
    // is more realistic than read-count drift: real R365 displays whatever
    // its internal state actually says.
    class PostApproveDriftDriver extends SimulatedR365BdDriver {
      async readDepositTotal(): Promise<number> {
        const state = this.inspect();
        if (state?.bd.status === 'Approved') return 1700.00;
        return super.readDepositTotal();
      }
    }
    const driver = new PostApproveDriftDriver();
    const result = await runUberCommitGraph(baseInput({ r365Driver: driver }));
    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('post_approve_drift');
    expect(driver.inspect()!.bd.status).toBe('Unapproved');
  });
});

// ─── Audit fail-closed ────────────────────────────────────────────────────

describe('runUberCommitGraph — audit fail-closed (V2)', () => {
  it('refuses before any R365 mutation if audit-pending insert fails', async () => {
    vi.mocked(recordUberReconAttempt).mockRejectedValue(new Error('Mongo down'));
    const driver = new SimulatedR365BdDriver();
    const result = await runUberCommitGraph(baseInput({ r365Driver: driver }));
    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('audit_persist_failed_pending');
    // R365 form may have been opened by node 4 (read side), but it must
    // NEVER have been ticked or had adjustments added.
    const state = driver.inspect();
    if (state) {
      expect(state.tickedRowIds.size).toBe(0);
      expect(state.adjustments).toHaveLength(0);
    }
  });

  it('downgrades outcome to refused if audit-complete persistently fails after approve', async () => {
    vi.mocked(completeUberReconAttempt).mockRejectedValue(new Error('Mongo down'));
    const result = await runUberCommitGraph(baseInput());
    // V2: even though R365 may be Approved, we cannot prove it without
    // the audit row, so we cannot claim success.
    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('audit_persist_failed_complete');
    expect(result.reason).toMatch(/may be Approved/);
  });
});

// ─── R365 driver failures ─────────────────────────────────────────────────

describe('runUberCommitGraph — R365 driver failures route to auto_unapprove', () => {
  it('handles an adjustment-row insertion failure', async () => {
    class FailOnAdjustmentDriver extends SimulatedR365BdDriver {
      private calls = 0;
      async addAdjustment(args: any): Promise<void> {
        this.calls += 1;
        if (this.calls === 3) throw new Error('Kendo froze');
        return super.addAdjustment(args);
      }
    }
    const result = await runUberCommitGraph(baseInput({ r365Driver: new FailOnAdjustmentDriver() }));
    expect(result.outcome).toBe('refused');
    // The error in this case bubbles as unexpected_error since the simulated
    // adapter doesn't tag with a specific reasonCode for Kendo freezes.
    expect(['unexpected_error', 'r365_adjustment_add_failed']).toContain(result.reasonCode);
  });

  it('handles approve rejection cleanly', async () => {
    class RejectingDriver extends SimulatedR365BdDriver {
      async approve(): Promise<void> { throw new Error('R365 rejected'); }
    }
    const driver = new RejectingDriver();
    const result = await runUberCommitGraph(baseInput({ r365Driver: driver }));
    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('r365_approve_rejected');
    // BD was not Approved → no unapprove needed but autopath still ran.
    expect(driver.inspect()!.bd.status).toBe('Unapproved');
  });
});

// ─── UEM daily-strip cross-check (high-fidelity refactor) ─────────────────

describe('runUberCommitGraph — UEM daily-strip cross-check', () => {
  it('refuses when UEM shows non-zero sales for a day R365 has no row for', async () => {
    class MissingDayDriver extends SimulatedR365BdDriver {
      async listUndepositedUberEats() {
        const all = await super.listUndepositedUberEats();
        return all.filter(r => r.date !== '2026-05-09');  // UEM has 5/9 = $539.03; R365 drops it
      }
    }
    const result = await runUberCommitGraph(baseInput({ r365Driver: new MissingDayDriver() }));
    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('r365_missing_in_period_days');
    expect(result.reason).toContain('2026-05-09');
  });

  it('proceeds when R365 is missing a day that UEM also shows as zero (legit 0-sales day)', async () => {
    class ZeroSalesDayUem extends SimulatedUemDriver {
      async readPayBreakdown() {
        const base = await super.readPayBreakdown();
        // Force 5/9 to zero on UEM's side too.
        if (base.dailyBreakdown) {
          base.dailyBreakdown = base.dailyBreakdown.map(d =>
            d.date === '2026-05-09' ? { ...d, sales: 0, totalPayout: 0 } : d,
          );
        }
        // Adjust totalPayout + earnings to reflect the lost day so the
        // breakdown self-check still passes ($539.03 sales removed,
        // $366.76 payout removed).
        base.earnings    -= 539.03;
        base.totalPayout -= 366.76;
        return base;
      }
    }
    class MissingDayR365 extends SimulatedR365BdDriver {
      async listUndepositedUberEats() {
        const all = await super.listUndepositedUberEats();
        return all.filter(r => r.date !== '2026-05-09');
      }
    }
    const result = await runUberCommitGraph(baseInput({
      uemDriver:  new ZeroSalesDayUem(),
      r365Driver: new MissingDayR365(),
    }));
    // Cross-check passes (UEM also has 0 for 5/9). Plan won't tie because
    // the abstract math no longer balances; a downstream gate fires.
    // The point of THIS test: node 4's UEM cross-check was bypassed.
    expect(result.reasonCode).not.toBe('r365_missing_in_period_days');
  });

  it('falls back to UBER_RECON_MIN_IN_PERIOD_DAYS when UEM daily strip is absent', async () => {
    process.env.UBER_RECON_MIN_IN_PERIOD_DAYS = '6';
    class NoDailyStripUem extends SimulatedUemDriver {
      async readPayBreakdown() {
        const base = await super.readPayBreakdown();
        return { ...base, dailyBreakdown: null };
      }
    }
    class SixDayDriver extends SimulatedR365BdDriver {
      async listUndepositedUberEats() {
        const all = await super.listUndepositedUberEats();
        return all.filter(r => r.date !== '2026-05-09');
      }
    }
    const result = await runUberCommitGraph(baseInput({
      uemDriver:  new NoDailyStripUem(),
      r365Driver: new SixDayDriver(),
    }));
    expect(result.reasonCode).not.toBe('r365_missing_in_period_days');
    delete process.env.UBER_RECON_MIN_IN_PERIOD_DAYS;
  });
});

// ─── Ledger-state gate (the duplicate-BD safety) ──────────────────────────

describe('runUberCommitGraph — gate_ledger_state', () => {
  it('refuses with already_approved when ledger row is in approved state', async () => {
    vi.mocked(getLedgerRow).mockResolvedValue({
      _id:                    '21 - Quail Roost:2026-05-04',
      locationCode:           '21 - Quail Roost',
      payPeriodStart:         '2026-05-04',
      payPeriodEnd:           '2026-05-10',
      expectedSettlementDate: '2026-05-12',
      state:                  'approved',
      attemptCount:           1,
      lastRunId:              'prior-run',
      lastRunStartedAt:       new Date(),
      lastRunCompletedAt:     new Date(),
      lastReasonCode:         null,
      lastReason:             null,
      bdNumber:               'BD072305',
      diffAmount:             -1.88,
      residualAccountId:      '44500 - Ubereats /Diff',
      needsOperatorReview:    false,
      operatorNote:           null,
      createdAt:              new Date(),
      updatedAt:              new Date(),
    } as any);
    const driver = new SimulatedR365BdDriver();
    const result = await runUberCommitGraph(baseInput({ r365Driver: driver }));
    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('already_approved');
    expect(result.reason).toContain('BD072305');
    // No R365 mutation whatsoever — the form wasn't even opened.
    expect(driver.inspect()).toBeNull();
    // No audit-pending row was created either.
    expect(recordUberReconAttempt).not.toHaveBeenCalled();
  });

  it('refuses with concurrent_run when ledger row is in running state', async () => {
    vi.mocked(getLedgerRow).mockResolvedValue({
      _id:           '21 - Quail Roost:2026-05-04',
      locationCode:  '21 - Quail Roost',
      payPeriodStart: '2026-05-04',
      state:         'running',
      attemptCount:  1,
      lastRunId:     'other-graph-run',
      lastRunStartedAt: new Date(),
    } as any);
    const result = await runUberCommitGraph(baseInput());
    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('concurrent_run');
    expect(result.reason).toContain('other-graph-run');
  });

  it('proceeds when ledger row is in ready state', async () => {
    vi.mocked(getLedgerRow).mockResolvedValue({
      _id:           '21 - Quail Roost:2026-05-04',
      locationCode:  '21 - Quail Roost',
      payPeriodStart: '2026-05-04',
      state:         'ready',
      attemptCount:  0,
    } as any);
    const result = await runUberCommitGraph(baseInput());
    expect(result.outcome).toBe('approved');
  });

  it('proceeds when ledger row is in escalated state (auto-retry)', async () => {
    vi.mocked(getLedgerRow).mockResolvedValue({
      _id:            '21 - Quail Roost:2026-05-04',
      locationCode:   '21 - Quail Roost',
      payPeriodStart: '2026-05-04',
      state:          'escalated',
      attemptCount:   1,
      lastReasonCode: 'diff_sign_drift',
    } as any);
    const result = await runUberCommitGraph(baseInput());
    // Should not refuse at the ledger gate — proceeds and approves cleanly
    // since the simulated drivers don't reproduce whatever caused the prior
    // escalation. In production this run would either reproduce the
    // sign-drift or succeed; either way it's not a duplicate-BD risk.
    expect(result.outcome).toBe('approved');
  });

  it('proceeds when no ledger row exists yet (graph creates it downstream)', async () => {
    vi.mocked(getLedgerRow).mockResolvedValue(null);
    const result = await runUberCommitGraph(baseInput());
    expect(result.outcome).toBe('approved');
  });

  // ─── Sync-idempotency: bdNumber + audit-history defence-in-depth ────────

  it('refuses with bd_already_exists when bdNumber is set even though state is not approved', async () => {
    // Partial-failure scenario: R365 saw an Approve click and minted BD072305,
    // but our post-approve ledger writeback crashed. Row is still 'running'
    // (or got reset to 'escalated') but the BD exists in R365. Re-running
    // would create a SECOND BD — refuse.
    vi.mocked(getLedgerRow).mockResolvedValue({
      _id:                    '21 - Quail Roost:2026-05-04',
      locationCode:           '21 - Quail Roost',
      payPeriodStart:         '2026-05-04',
      payPeriodEnd:           '2026-05-10',
      expectedSettlementDate: '2026-05-12',
      state:                  'escalated',          // ← NOT 'approved'
      attemptCount:           1,
      lastRunId:              'crashed-run',
      lastRunStartedAt:       new Date(),
      lastRunCompletedAt:     null,
      lastReasonCode:         'audit_persist_failed_complete',
      lastReason:             'post-approve writeback crashed',
      bdNumber:               'BD072305',           // ← BD exists in R365
      diffAmount:             -1.88,
      residualAccountId:      '44500 - Ubereats /Diff',
      needsOperatorReview:    true,
      operatorNote:           null,
      createdAt:              new Date(),
      updatedAt:              new Date(),
    } as any);

    const driver = new SimulatedR365BdDriver();
    const result = await runUberCommitGraph(baseInput({ r365Driver: driver }));
    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('bd_already_exists');
    expect(result.reason).toContain('BD072305');
    // No R365 mutation — form never opened.
    expect(driver.inspect()).toBeNull();
    expect(recordUberReconAttempt).not.toHaveBeenCalled();
  });

  it('refuses with already_synced_per_audit when audit history shows a prior approved attempt', async () => {
    // Independent-record check: even with no ledger row (or a wiped one),
    // if the recon-audit collection has a prior outcome='approved' for this
    // (location, period), refuse. The audit collection is the durable
    // evidence of what made it to R365.
    vi.mocked(getLedgerRow).mockResolvedValue(null);     // no ledger row
    vi.mocked(getUberReconHistory).mockResolvedValue([
      {
        _id:               'evt-abc',
        runId:             'prior-run',
        locationCode:      '21 - Quail Roost',
        payPeriodStart:    '2026-05-04',
        outcome:           'approved',
        status:            'completed',
        startedAt:         new Date('2026-05-13T10:00:00Z'),
        completedAt:       new Date('2026-05-13T10:02:30Z'),
        r365Bd:            { bdNumber: 'BD072305', formUrl: '...', status: 'Approved' },
      } as any,
    ]);

    const driver = new SimulatedR365BdDriver();
    const result = await runUberCommitGraph(baseInput({ r365Driver: driver }));
    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('already_synced_per_audit');
    expect(result.reason).toContain('BD072305');
    expect(result.reason).toContain('evt-abc');
    // No R365 mutation, no new audit-pending row.
    expect(driver.inspect()).toBeNull();
    expect(recordUberReconAttempt).not.toHaveBeenCalled();
  });

  it('proceeds when audit history has only refused/escalated attempts (no prior success)', async () => {
    vi.mocked(getUberReconHistory).mockResolvedValue([
      { _id: 'evt-1', outcome: 'refused',   startedAt: new Date(), completedAt: new Date() } as any,
      { _id: 'evt-2', outcome: 'escalated', startedAt: new Date(), completedAt: new Date() } as any,
    ]);
    const result = await runUberCommitGraph(baseInput());
    expect(result.outcome).toBe('approved');     // happy path runs
  });

  it('refuses on audit history check BEFORE looking at the ledger row', async () => {
    // Ledger row state is innocuous (ready) but audit shows prior approval.
    // The audit-history check runs first so it wins. This is the
    // belt-and-braces case where the ledger got corrupted/reset but the
    // audit is intact.
    vi.mocked(getLedgerRow).mockResolvedValue({
      _id: 'x', locationCode: '21 - Quail Roost', payPeriodStart: '2026-05-04',
      state: 'ready', attemptCount: 0,
    } as any);
    vi.mocked(getUberReconHistory).mockResolvedValue([
      { _id: 'evt-historical', outcome: 'approved',
        r365Bd: { bdNumber: 'BD999999' },
        startedAt: new Date(), completedAt: new Date() } as any,
    ]);
    const result = await runUberCommitGraph(baseInput());
    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('already_synced_per_audit');
    expect(result.reason).toContain('BD999999');
  });

  it('promotes expected → ready → running when operator runs before settlement-date promotion', async () => {
    // gate_ledger_state allows 'expected' (no ledger row found → proceed).
    // audit_pending now tries `ready → running` first, falls back to
    // `expected → ready` + `ready → running` for operator-override runs.
    vi.mocked(getLedgerRow).mockResolvedValue(null);

    // Mock transitionLedger so the FIRST `ready → running` call fails (row
    // is still 'expected'), the SECOND `expected → ready` succeeds, and
    // the THIRD `ready → running` succeeds. Order matters — vi.fn keeps
    // call history.
    vi.mocked(transitionLedgerMock).mockReset()
      // ready → running #1 (fails because the row is still 'expected')
      .mockResolvedValueOnce({ ok: false, row: null, reason: 'stale_from_state' })
      // expected → ready (fallback promote)
      .mockResolvedValueOnce({ ok: true, row: { _id: 'x', state: 'ready' } as any })
      // ready → running #2 (after promote)
      .mockResolvedValueOnce({ ok: true, row: { _id: 'x', state: 'running' } as any })
      // complete_audit's terminal transition
      .mockResolvedValue({ ok: true, row: { _id: 'x', state: 'approved' } as any });

    const result = await runUberCommitGraph(baseInput());
    expect(result.outcome).toBe('approved');

    const calls = vi.mocked(transitionLedgerMock).mock.calls;
    const fromStates = calls.map(c => c[0].fromState);
    // Must have attempted the operator-override fallback path.
    expect(fromStates).toContain('expected');
  });
});

// ─── Sign-drift gate (pattern_strict_zero_with_diff_residual gate #3) ─────

describe('runUberCommitGraph — gate_diff_sign_drift', () => {
  it('skips when there is insufficient history (<3 significant prior runs)', async () => {
    vi.mocked(getRecentLocationResiduals).mockResolvedValue([-1.88, -2.10]);  // only 2 priors
    const events: NodeEvent[] = [];
    const result = await runUberCommitGraph(baseInput({ onNodeEvent: e => events.push(e) }));
    expect(result.outcome).toBe('approved');
    const signSkip = events.find(e => e.nodeId === 'gate_diff_sign_drift' && e.eventType === 'skipped');
    expect(signSkip?.details).toMatchObject({ reason: 'insufficient_history' });
  });

  it('skips when current estimate magnitude is below noise threshold', async () => {
    // Drive estimated /Diff to ~0 by shifting earnings (and thus totalPayout)
    // so toast + mapped exactly equals payout. Earnings must move together
    // with totalPayout to preserve fetch_uber_payout's Σ(parts) self-check.
    class TidyUem extends SimulatedUemDriver {
      async readPayBreakdown() {
        const p = await super.readPayBreakdown();
        const mappedSum    = -(214.57 + 635.33 + 24.45 + 177.46);     // -1051.81
        const newTotal     = 2772.56 + mappedSum;                      //  1720.75
        const totalDelta   = newTotal - p.totalPayout;                 //  + 1.88
        p.totalPayout = newTotal;
        p.earnings    = p.earnings + totalDelta;                       // keep Σ(parts) invariant
        return p;
      }
    }
    vi.mocked(getRecentLocationResiduals).mockResolvedValue([-1.88, -2.10, -1.95, -1.77]);
    const events: NodeEvent[] = [];
    await runUberCommitGraph(baseInput({ uemDriver: new TidyUem(), onNodeEvent: e => events.push(e) }));
    const signSkip = events.find(e => e.nodeId === 'gate_diff_sign_drift' && e.eventType === 'skipped');
    expect(signSkip?.details).toMatchObject({ reason: 'sub-noise-magnitude' });
  });

  it('escalates when current /Diff sign flips vs ≥75% of historical runs', async () => {
    // Historical residuals all negative; current is negative too BUT we'll
    // flip the simulated payout so the estimate goes positive.
    vi.mocked(getRecentLocationResiduals).mockResolvedValue([-1.88, -2.10, -1.95, -1.77]);
    class PositiveDiffUem extends SimulatedUemDriver {
      async readPayBreakdown() {
        const p = await super.readPayBreakdown();
        // Make totalPayout HIGHER than toast - mapped, so /Diff goes positive.
        p.totalPayout = 1722.00;  // mapped sum = -1051.81; toast = 2772.56; → diff = 1722 - (2772.56-1051.81) = +1.25
        return p;
      }
    }
    // Widen breakdown-consistency tolerance by adjusting sub-parts too.
    class PositiveDiffUem2 extends PositiveDiffUem {
      async readPayBreakdown() {
        const p = await super.readPayBreakdown();
        // Keep the Σ(parts) ≈ totalPayout invariant happy.
        p.earnings = p.totalPayout - p.marketing - p.uberFees - p.netOrderErrorAdjustments - p.netTaxes;
        return p;
      }
    }
    const result = await runUberCommitGraph(baseInput({ uemDriver: new PositiveDiffUem2() }));
    expect(result.outcome).toBe('escalated');
    expect(result.reasonCode).toBe('diff_sign_drift');
    expect(recordUberReconAttempt).not.toHaveBeenCalled();  // fired before audit_pending
  });

  it('passes when the current sign matches the historical pattern', async () => {
    vi.mocked(getRecentLocationResiduals).mockResolvedValue([-1.88, -2.10, -1.95, -1.77]);  // all negative
    const result = await runUberCommitGraph(baseInput());                                    // canonical /Diff = -1.88 (also negative)
    expect(result.outcome).toBe('approved');
    expect(result.reasonCode).toBeNull();
  });
});

// ─── UEM consistency check ─────────────────────────────────────────────────

describe('runUberCommitGraph — UEM breakdown self-check', () => {
  it('refuses if Σ(parts) drifts more than $0.50 from totalPayout', async () => {
    class InconsistentUem extends SimulatedUemDriver {
      async readPayBreakdown() {
        const p = { ...DEFAULT_UEM_FIXTURES[0].payout };
        p.totalPayout += 100;  // Now sum-of-parts disagrees by $100.
        return p;
      }
    }
    const result = await runUberCommitGraph(baseInput({ uemDriver: new InconsistentUem() }));
    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('uem_breakdown_inconsistent');
    expect(recordUberReconAttempt).not.toHaveBeenCalled();
  });
});

describe('runUberPlanPreview — read-only graph', () => {
  it('computes the plan estimate WITHOUT writing to R365 or audit store', async () => {
    const r365Driver = new SimulatedR365BdDriver(DEFAULT_R365_FIXTURES);
    const result = await runUberPlanPreview(baseInput({ r365Driver }));
    expect(result.outcome).toBe('planned');
    expect(result.uberPayout).toBeTruthy();
    expect(result.toastInPeriodTotal).toBeGreaterThan(0);
    expect(result.planEstimate).toBeTruthy();
    expect(result.planEstimate!.mappedAdjustments).toHaveLength(4);
    expect(result.previewedAt).toBeTruthy();
    // No audit-store writes during a preview.
    expect(recordUberReconAttempt).not.toHaveBeenCalled();
    expect(completeUberReconAttempt).not.toHaveBeenCalled();
    // No R365 mutations either — the form was opened (read path) but no
    // fields were typed, no rows ticked, no adjustments added.
    const state = r365Driver.inspect();
    expect(state).toBeTruthy();
    expect(state!.checkingAccount).toBeNull();
    expect(state!.location).toBeNull();
    expect(state!.adjustments).toHaveLength(0);
    expect(state!.tickedRowIds.size).toBe(0);
    expect(state!.bd.status).toBe('Unapproved');
  });

  it('returns refused with reasonCode when a gate short-circuits', async () => {
    vi.mocked(lookupStoreTriple).mockResolvedValueOnce({ status: 'stale', triple: null });
    const result = await runUberPlanPreview(baseInput());
    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('triple_missing');
    expect(result.planEstimate).toBeNull();
  });
});

// ─── CSV-ledger source for fetch_uber_payout ────────────────────────────
//
// Pre-2026-05-15, fetch_uber_payout unconditionally called the UemDriver.
// That blocked approval when UBER_RECON_UEM_DRIVER=not-implemented even
// though the CSV ingest had already populated the ledger row with the
// payout. Now: if previewUberPayoutRaw is on the row, use it; UEM driver
// is never touched.

describe('runUberCommitGraph — CSV-ledger payout source', () => {
  it('uses previewUberPayoutRaw from the ledger row when present, never calls UemDriver', async () => {
    // Quail Roost 5/4 row carries a CSV-derived payout (from save_previews).
    vi.mocked(getLedgerRow).mockResolvedValue({
      _id:                    '21 - Quail Roost:2026-05-04',
      locationCode:           '21 - Quail Roost',
      payPeriodStart:         '2026-05-04',
      payPeriodEnd:           '2026-05-10',
      expectedSettlementDate: '2026-05-12',
      state:                  'ready',
      attemptCount:           0,
      // CSV-derived payout — matches the Quail Roost test fixture so the
      // downstream nodes (plan-estimate / live /Diff / verify) all line up.
      previewUberPayoutRaw: {
        totalPayout:                   774.35,
        earnings:                      1230.59,
        marketing:                     -56.16,
        uberFees:                      -312.45,
        netOrderErrorAdjustments:      -21.07,
        netTaxes:                      -66.56,
        taxOnEarnings:                 86.14,
        taxOnNetOrderErrorAdjustments: 0,
        marketplaceFacilitatorTax:     -152.70,
        settlementDate:                '2026-05-12',
        transactionId:                 'uber-tx-csv',
        dailyBreakdown: [
          { date: '2026-05-04', sales: 200, totalPayout: 130 },
          { date: '2026-05-05', sales: 200, totalPayout: 130 },
          { date: '2026-05-06', sales: 200, totalPayout: 130 },
          { date: '2026-05-07', sales: 200, totalPayout: 130 },
          { date: '2026-05-08', sales: 200, totalPayout: 130 },
          { date: '2026-05-09', sales: 200, totalPayout: 130 },
          { date: '2026-05-10', sales: 30.59, totalPayout: -5.65 },
        ],
      },
    } as any);

    // UemDriver = NotImplemented — proves the graph never calls it.
    const uemDriver  = new NotImplementedUemDriver();
    const r365Driver = new SimulatedR365BdDriver();

    const events: NodeEvent[] = [];
    const result = await runUberCommitGraph(baseInput({
      uemDriver, r365Driver,
      onNodeEvent: e => events.push(e),
    }));

    expect(result.outcome).toBe('approved');
    // The fetch_uber_payout node completed with source='csv-ledger'.
    const fetched = events.find(e => e.nodeId === 'fetch_uber_payout' && e.eventType === 'completed');
    expect(fetched).toBeDefined();
    expect((fetched as any).details?.source).toBe('csv-ledger');
    // NotImplementedUemDriver would have thrown if any method was called.
    // Reaching 'approved' is the assertion.
  });

  it('falls back to the UemDriver when the row has no CSV payload', async () => {
    // No row → falls through to UEM driver path. SimulatedUemDriver has
    // Quail Roost in DEFAULT_UEM_FIXTURES, so this still approves.
    vi.mocked(getLedgerRow).mockResolvedValue(null);

    const events: NodeEvent[] = [];
    const result = await runUberCommitGraph(baseInput({
      onNodeEvent: e => events.push(e),
    }));
    expect(result.outcome).toBe('approved');
    const fetched = events.find(e => e.nodeId === 'fetch_uber_payout' && e.eventType === 'completed');
    expect((fetched as any).details?.source).toBe('uem-driver');
  });

  // Hollywood 5/11 production regression — caught 2026-05-15. The old
  // sum-of-parts formula used `netTaxes` (Carlos's identity, ≈ 0) instead
  // of the explicit tax fields, so high-volume CSV-derived payouts
  // refused with uem_breakdown_inconsistent on perfectly valid data.
  it('accepts a high-volume CSV payload where the OLD formula would refuse', async () => {
    // Synthesized to match the Hollywood 5/11 shape: substantial earnings,
    // realistic Uber fee + MFT magnitudes, non-zero taxOnNoeAdj. Under
    // Carlos's identity, netTaxes = taxOnEarnings + taxOnNoeAdj + MFT.
    // The OLD formula (earnings + marketing + uberFees + NOE + netTaxes)
    // double-counts taxOnNoeAdj because NOE already includes it; broke at
    // bakery scale.
    const SHAPE = {
      // Sales (excl. tax) — what UEM reports as "earnings"
      earnings:                      9542.18,
      // Tax on sales — collected by Uber from the customer
      taxOnEarnings:                 668.95,
      // Order error adjustments incl. tax (refunds)
      netOrderErrorAdjustments:      -148.20,
      // Of which:
      taxOnNetOrderErrorAdjustments: -8.71,
      // Marketplace facilitator tax: Uber remits this to FL DOR on
      // operator's behalf, so it nets OUT of operator's payout
      marketplaceFacilitatorTax:     -660.24,
      marketing:                     -340.05,
      uberFees:                      -2418.30,
      // Total payout per CSV's "Total payout" column
      totalPayout:                   6644.34,
      settlementDate:                '2026-05-19',
      transactionId:                 'uber-hollywood-5-11',
      netTaxes:                      0,       // ignored by new check; Carlos identity ≈ 0
    };
    // Verify the test fixture is algebraically consistent under the new check:
    // earnings + taxOnEarnings + NOE + marketing + uberFees + MFT === totalPayout
    const expected = SHAPE.earnings + SHAPE.taxOnEarnings
                   + SHAPE.netOrderErrorAdjustments
                   + SHAPE.marketing + SHAPE.uberFees
                   + SHAPE.marketplaceFacilitatorTax;
    expect(Math.abs(expected - SHAPE.totalPayout)).toBeLessThan(0.01);

    vi.mocked(getLedgerRow).mockResolvedValue({
      _id:           '01 - Hollywood:2026-05-11',
      locationCode:  '01 - Hollywood',
      payPeriodStart:'2026-05-11',
      payPeriodEnd:  '2026-05-17',
      state:         'ready',
      previewUberPayoutRaw: SHAPE,
    } as any);
    vi.mocked(lookupStoreTriple).mockResolvedValue({
      status: 'fresh',
      triple: {
        uemStoreId:          'hollywood-uem-id',
        uemStoreName:        'CAO Bakery & Cafe (Hollywood)',
        r365Location:        '01 - Hollywood',
        r365CheckingAccount: '14001 - Hollywood -1234',
        lastVerifiedAt:      new Date('2026-05-01'),
      },
    });

    const result = await runUberCommitGraph(baseInput({
      locationCode:    '01 - Hollywood',
      payPeriodStart:  '2026-05-11',
      payPeriodEnd:    '2026-05-17',
      uemDriver:       new NotImplementedUemDriver(),
    }));
    // Used to refuse with uem_breakdown_inconsistent under the old formula.
    // Now passes the CSV check and proceeds to the R365 leg.
    expect(result.reasonCode).not.toBe('uem_breakdown_inconsistent');
  });

  it('refuses cleanly when CSV payload is corrupted (Σ(parts) ≠ totalPayout)', async () => {
    vi.mocked(getLedgerRow).mockResolvedValue({
      _id:           '21 - Quail Roost:2026-05-04',
      locationCode:  '21 - Quail Roost',
      payPeriodStart:'2026-05-04',
      payPeriodEnd:  '2026-05-10',
      state:         'ready',
      previewUberPayoutRaw: {
        totalPayout:                   100.00,    // ← doesn't match parts
        earnings:                      1000.00,
        marketing:                     0,
        uberFees:                      0,
        netOrderErrorAdjustments:      0,
        netTaxes:                      0,
        taxOnEarnings:                 0,
        taxOnNetOrderErrorAdjustments: 0,
        marketplaceFacilitatorTax:     0,
        settlementDate:                '2026-05-12',
        transactionId:                 'uber-tx-bad',
      },
    } as any);

    const result = await runUberCommitGraph(baseInput({
      uemDriver: new NotImplementedUemDriver(),
    }));
    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('uem_breakdown_inconsistent');
    expect(result.reason).toContain('(CSV source)');
  });
});

// ─── gate_existing_bd_in_r365 (R-UBER-7 closure) ────────────────────────

describe('runUberCommitGraph — gate_existing_bd_in_r365', () => {
  it('refuses with bd_already_posted_in_r365 when cache shows an Approved BD for this (location, settlement-date)', async () => {
    vi.mocked(getLedgerRow).mockResolvedValue({
      _id:                    '21 - Quail Roost:2026-05-04',
      locationCode:           '21 - Quail Roost',
      payPeriodStart:         '2026-05-04',
      payPeriodEnd:           '2026-05-10',
      expectedSettlementDate: '2026-05-12',
      state:                  'ready',
      attemptCount:           0,
    } as any);
    vi.mocked(findExistingBdForPeriod).mockResolvedValue({
      bdNumber:        'BD072305',
      locationCode:    '21 - Quail Roost',
      settlementDate:  '2026-05-12',
      depositTotal:    1718.87,
      checkingAccount: '14033 - Quail Roost -1813',
      status:          'Approved',
      observedAt:      new Date('2026-05-15T12:00:00Z'),
    });

    const result = await runUberCommitGraph(baseInput());
    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('bd_already_posted_in_r365');
    expect(result.reason).toContain('BD072305');
    expect(result.reason).toContain('1718.87');
    expect(result.reason).toContain('R-UBER-7');
  });

  it('proceeds when cache has an Unapproved BD (draft — warn, do not block)', async () => {
    vi.mocked(getLedgerRow).mockResolvedValue({
      locationCode:           '21 - Quail Roost',
      payPeriodStart:         '2026-05-04',
      payPeriodEnd:           '2026-05-10',
      expectedSettlementDate: '2026-05-12',
      state:                  'ready',
    } as any);
    vi.mocked(findExistingBdForPeriod).mockResolvedValue({
      bdNumber:        'BD-DRAFT',
      locationCode:    '21 - Quail Roost',
      settlementDate:  '2026-05-12',
      depositTotal:    0,
      checkingAccount: '14033 - Quail Roost -1813',
      status:          'Unapproved',         // ← draft, not posted
      observedAt:      new Date(),
    });
    const result = await runUberCommitGraph(baseInput());
    // Unapproved BD is a warning, not a refusal — runs through to 'approved'
    // via the simulated drivers.
    expect(result.outcome).toBe('approved');
  });

  it('proceeds when cache is empty', async () => {
    vi.mocked(getLedgerRow).mockResolvedValue({
      locationCode:           '21 - Quail Roost',
      payPeriodStart:         '2026-05-04',
      expectedSettlementDate: '2026-05-12',
      state:                  'ready',
    } as any);
    vi.mocked(findExistingBdForPeriod).mockResolvedValue(null);
    const result = await runUberCommitGraph(baseInput());
    expect(result.outcome).toBe('approved');
  });

  it('proceeds (skipped) when ledger row has no settlement date — cache can\'t be queried', async () => {
    vi.mocked(getLedgerRow).mockResolvedValue({
      locationCode:           '21 - Quail Roost',
      payPeriodStart:         '2026-05-04',
      expectedSettlementDate: null,           // ← missing
      state:                  'ready',
    } as any);
    const events: NodeEvent[] = [];
    const result = await runUberCommitGraph(baseInput({ onNodeEvent: e => events.push(e) }));
    expect(result.outcome).toBe('approved');
    // Find the TERMINAL event for the gate (started is always first; we
    // care about whether it ended in skipped or completed — both proceed).
    const gateEvents = events.filter(e => e.nodeId === 'gate_existing_bd_in_r365');
    const terminal   = gateEvents[gateEvents.length - 1];
    expect(terminal).toBeDefined();
    expect(['skipped', 'completed']).toContain(terminal.eventType);
  });
});
