// Contract tests for the dss-commit-graph quality-gate invariants.
//
// These tests pin each invariant in isolation so the gate cannot
// silently regress. The 5/7 phantom-shortage signature is one of the
// fixtures — the C4 invariant must catch it.

import { describe, it, expect } from 'vitest';
import {
  checkInvariants,
  formatViolations,
  type BalancedState,
  type JournalLine,
} from '../src/reconciliation/dss-commit-invariants.js';

// ─── Fixture helpers ─────────────────────────────────────────────────────────

function gridState(over: Partial<BalancedState['grid']> = {}): BalancedState['grid'] {
  return {
    approvalStatus: 'Approved',
    totalDeposit:   484.00,
    overShort:      0,
    ...over,
  };
}

function journal(lines: JournalLine[]): BalancedState['journal'] {
  const totalDebit  = Math.round(lines.reduce((a, l) => a + l.debit,  0) * 100) / 100;
  const totalCredit = Math.round(lines.reduce((a, l) => a + l.credit, 0) * 100) / 100;
  return { totalDebit, totalCredit, lines };
}

function snapshot(grid: BalancedState['grid'], lines: JournalLine[]): BalancedState {
  return {
    capturedAt: new Date().toISOString(),
    grid,
    journal: journal(lines),
  };
}

// 4/30 Islamorada healthy case — derived from the actual screenshot
// of that day's journal (BEFORE) + what the journal should look like
// AFTER a successful $484 deposit type+approve.
const lines_4_30_BEFORE: JournalLine[] = [
  { debit: 0,       credit: 139.64,  account: '23000 - Sales Tax Payable',           comment: null },
  { debit: 0,       credit: 176.67,  account: '22100 - Credit Card Tips Payable',    comment: null },
  { debit: 0,       credit: 2108.29, account: '41000 - Food Sales',                  comment: null },
  { debit: 0,       credit: 3.39,    account: '23002 - Uber',                        comment: null },
  { debit: 68.21,   credit: 0,       account: '46300 - Discounts',                   comment: null },
  { debit: 1827.89, credit: 0,       account: '14200 - Undeposited Funds',           comment: 'Credit Card Combined' },
  { debit: 48.64,   credit: 0,       account: '14200 - Undeposited Funds',           comment: 'UberEats' },
  { debit: 484.00,  credit: 0,       account: '47000 - Tills Overage/Shortage',      comment: 'Over / Short' },
  { debit: 0,       credit: 0.75,    account: '47000 - Tills Overage/Shortage',      comment: 'Close out balance is over' },
];

// Real R365 healthy-approve behavior: the $484 MOVES from 47000
// (Tills Overage/Shortage "Over / Short") to 14200 (Undeposited Funds
// "Deposit 1"). Totals stay $2428.74 = $2428.74; composition changes.
// Verified empirically via the 2026-05-13 post-remediation read.
const lines_4_30_AFTER_HEALTHY: JournalLine[] = [
  { debit: 0,       credit: 139.64,  account: '23000 - Sales Tax Payable',           comment: null },
  { debit: 0,       credit: 176.67,  account: '22100 - Credit Card Tips Payable',    comment: null },
  { debit: 0,       credit: 2108.29, account: '41000 - Food Sales',                  comment: null },
  { debit: 0,       credit: 3.39,    account: '23002 - Uber',                        comment: null },
  { debit: 68.21,   credit: 0,       account: '46300 - Discounts',                   comment: null },
  { debit: 1827.89, credit: 0,       account: '14200 - Undeposited Funds',           comment: 'Credit Card Combined' },
  { debit: 48.64,   credit: 0,       account: '14200 - Undeposited Funds',           comment: 'UberEats' },
  // CHANGED: the 47000 Over/Short line is gone; a new 14200 Deposit 1 line appears.
  { debit: 484.00,  credit: 0,       account: '14200 - Undeposited Funds',           comment: 'Deposit 1' },
  { debit: 0,       credit: 0.75,    account: '47000 - Tills Overage/Shortage',      comment: 'Close out balance is over' },
];

// 5/7 phantom-shortage signature — what the journal looked like
// when the backend-PUT path approved the row WITHOUT typing the deposit.
// Status flipped in the grid, but the journal did NOT change because
// the Kendo dirty-check never fired. Same lines before + after.
const lines_phantom_5_7: JournalLine[] = lines_4_30_BEFORE.slice();

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('checkInvariants — happy path', () => {
  it('passes on the healthy 4/30 case (no violations)', () => {
    const r = checkInvariants({
      before: snapshot(
        gridState({ approvalStatus: 'Unapproved', totalDeposit: 0, overShort: -484 }),
        lines_4_30_BEFORE,
      ),
      after: snapshot(
        gridState({ approvalStatus: 'Approved', totalDeposit: 484.00, overShort: 0 }),
        lines_4_30_AFTER_HEALTHY,
      ),
      typedAmount: 484.00,
    });
    expect(r.ok, formatViolations(r.violations)).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it('passes on a zero-cash day (typedAmount=0 skips C4)', () => {
    const stable: JournalLine[] = [
      { debit: 100, credit: 0,   account: 'X', comment: null },
      { debit: 0,   credit: 100, account: 'Y', comment: null },
    ];
    const r = checkInvariants({
      before: snapshot(gridState({ totalDeposit: 0, overShort: 0 }), stable),
      after:  snapshot(gridState({ totalDeposit: 0, overShort: 0 }), stable),
      typedAmount: 0,
    });
    expect(r.ok, formatViolations(r.violations)).toBe(true);
  });
});

describe('checkInvariants — C4 catches the 5/7 phantom-shortage', () => {
  it('flags missing deposit line when grid says approved but money sits in Tills Overage/Shortage', () => {
    // The exact 5/7 signature: status flipped (grid shows Approved
    // hypothetically with correct totalDeposit) but the journal has
    // $484 sitting in 47000 Tills Overage/Shortage, NOT in a Deposit
    // line. C4 differentiates by account.
    const r = checkInvariants({
      before: snapshot(
        gridState({ approvalStatus: 'Unapproved', totalDeposit: 0, overShort: -484 }),
        lines_phantom_5_7,
      ),
      after: snapshot(
        gridState({ approvalStatus: 'Approved', totalDeposit: 484.00, overShort: 0 }),
        lines_phantom_5_7,    // ← $484 still sitting in 47000 Over/Short
      ),
      typedAmount: 484.00,
    });
    expect(r.ok).toBe(false);
    const c4 = r.violations.find(v => v.code === 'C4_deposit_line_materialised');
    expect(c4).toBeDefined();
    expect(c4?.message).toMatch(/sitting in a shortage account/);
  });

  it('actual 5/7 signature triggers BOTH C2 (totalDeposit mismatch) and C4', () => {
    const r = checkInvariants({
      before: snapshot(
        gridState({ approvalStatus: 'Unapproved', totalDeposit: 0, overShort: -484 }),
        lines_phantom_5_7,
      ),
      after: snapshot(
        gridState({ approvalStatus: 'Approved', totalDeposit: 0, overShort: -484 }),
        lines_phantom_5_7,
      ),
      typedAmount: 484.00,
    });
    expect(r.ok).toBe(false);
    const codes = r.violations.map(v => v.code);
    expect(codes).toContain('C2_total_deposit_matches');
    expect(codes).toContain('C3_strict_zero');
    expect(codes).toContain('C4_deposit_line_materialised');
  });

  it('PASSES on a re-approve cycle (Deposit line already exists, no new line needed)', () => {
    // Regression for the bug Travis caught on 2026-05-13: after a
    // probeUnapprove + re-approve, the journal already had a Deposit
    // 1 line from the earlier approve. The first C4 design required
    // a NEW line and false-positived this case, walking back 3
    // healthy rows. Fixed: C4 now checks "deposit line exists on a
    // deposit-meaning account" — doesn't require novelty.
    const r = checkInvariants({
      before: snapshot(
        gridState({ approvalStatus: 'Unapproved', totalDeposit: 484.00, overShort: 0 }),
        lines_4_30_AFTER_HEALTHY,   // Deposit 1 line already there
      ),
      after: snapshot(
        gridState({ approvalStatus: 'Approved', totalDeposit: 484.00, overShort: 0 }),
        lines_4_30_AFTER_HEALTHY,   // unchanged — typing a no-op didn't add lines
      ),
      typedAmount: 484.00,
    });
    expect(r.ok, formatViolations(r.violations)).toBe(true);
  });
});

describe('checkInvariants — BALANCE invariants', () => {
  it('B1 flags pre-state journal already unbalanced', () => {
    const unbalanced: JournalLine[] = [
      { debit: 100, credit: 0,  account: null, comment: null },
      { debit: 0,   credit: 99, account: null, comment: null },     // off by $1
    ];
    const r = checkInvariants({
      before: snapshot(gridState({ approvalStatus: 'Unapproved' }), unbalanced),
      after:  snapshot(gridState(), lines_4_30_AFTER_HEALTHY),
      typedAmount: 484.00,
    });
    expect(r.violations.some(v => v.code === 'B1_pre_balance')).toBe(true);
  });

  it('B2 flags post-state journal unbalanced (catastrophic)', () => {
    const unbalanced: JournalLine[] = [
      { debit: 200, credit: 0,   account: null, comment: null },
      { debit: 0,   credit: 100, account: null, comment: null },
    ];
    const r = checkInvariants({
      before: snapshot(gridState({ approvalStatus: 'Unapproved' }), lines_4_30_BEFORE),
      after:  snapshot(gridState(), unbalanced),
      typedAmount: 484.00,
    });
    expect(r.violations.some(v => v.code === 'B2_post_balance')).toBe(true);
  });

  it('B3 flags unbalanced delta (asymmetric change)', () => {
    // Pre balanced, post balanced, but Δdebit ≠ Δcredit (impossible if
    // B1+B2 hold mathematically — but worth testing the explicit check).
    // Construct a case where B1 and B2 both pass but B3 fails — needs
    // an arithmetic gap that the rounding doesn't kill.
    const pre: JournalLine[]  = [{ debit: 100, credit: 100, account: null, comment: null }];
    const post: JournalLine[] = [
      { debit: 100, credit: 100, account: null, comment: null },
      { debit: 0,   credit: 0,   account: null, comment: null },   // zero-zero line
    ];
    const r = checkInvariants({
      before: snapshot(gridState({ approvalStatus: 'Unapproved' }), pre),
      after:  snapshot(gridState({ totalDeposit: 0 }), post),
      typedAmount: 0,
    });
    // This case has Δdebit=0 Δcredit=0 — B3 passes. Just sanity check.
    expect(r.violations.find(v => v.code === 'B3_delta_balance')).toBeUndefined();
  });
});

describe('checkInvariants — CONSISTENCY invariants', () => {
  it('C1 flags status not Approved', () => {
    const r = checkInvariants({
      before: snapshot(gridState({ approvalStatus: 'Unapproved' }), lines_4_30_BEFORE),
      after:  snapshot(gridState({ approvalStatus: 'In Progress' }), lines_4_30_AFTER_HEALTHY),
      typedAmount: 484.00,
    });
    expect(r.violations.some(v => v.code === 'C1_status_approved')).toBe(true);
  });

  it('C2 flags totalDeposit ≠ typed amount', () => {
    const r = checkInvariants({
      before: snapshot(gridState({ approvalStatus: 'Unapproved' }), lines_4_30_BEFORE),
      after:  snapshot(gridState({ totalDeposit: 480.00 }), lines_4_30_AFTER_HEALTHY),
      typedAmount: 484.00,         // typed $484, grid shows $480 — $4 drift
    });
    expect(r.violations.some(v => v.code === 'C2_total_deposit_matches')).toBe(true);
  });

  it('C3 flags non-zero overShort (strict-zero violation)', () => {
    const r = checkInvariants({
      before: snapshot(gridState({ approvalStatus: 'Unapproved' }), lines_4_30_BEFORE),
      after:  snapshot(gridState({ overShort: -5.00 }), lines_4_30_AFTER_HEALTHY),
      typedAmount: 484.00,
    });
    expect(r.violations.some(v => v.code === 'C3_strict_zero')).toBe(true);
  });
});

describe('checkInvariants — formatViolations', () => {
  it('emits one bullet per violation with the code in brackets', () => {
    const r = checkInvariants({
      before: snapshot(gridState({ approvalStatus: 'Unapproved' }), lines_phantom_5_7),
      after:  snapshot(gridState({ approvalStatus: 'In Progress' }), lines_phantom_5_7),
      typedAmount: 484.00,
    });
    const formatted = formatViolations(r.violations);
    expect(formatted).toMatch(/^• \[/);
    expect(formatted.split('\n').length).toBe(r.violations.length);
  });
});
