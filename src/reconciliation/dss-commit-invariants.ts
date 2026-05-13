// Quality-gate invariants for the DSS commit graph.
//
// Pure module — types + a pure checkInvariants() function. No I/O.
// The graph's snapshot_pre / snapshot_post nodes capture the data
// (grid + journal) into a BalancedState; assert_invariants runs this
// function and routes to auto_unapprove on any violation.
//
// Travis 2026-05-13: "the sequence of nodes should contain checks
// during the change. The nodes should ensure balance and consistency."
//
// Two invariant classes:
//
//   BALANCE — pure arithmetic on the journal.
//     B1: journal_before balanced  (debit ≈ credit, ε=0.005)
//     B2: journal_after  balanced
//     B3: Δdebit ≈ Δcredit         (the change was itself balanced)
//
//   CONSISTENCY — same fact agrees across grid + journal + form.
//     C1: grid_after.status == 'Approved'
//     C2: grid_after.totalDeposit ≈ typedAmount
//     C3: grid_after.overShort   ≈ 0          (strict-zero)
//     C4: a debit-side journal line ≈ typedAmount EXISTS IN AFTER that
//         was NOT present in BEFORE         (THE phantom-shortage gate —
//         status flipped without a deposit line materialising is exactly
//         the 5/7 backend-PUT signature)
//
// Half-cent epsilon throughout (matches strict-zero gate elsewhere).
// Books either close to the cent or refuse — no tolerance band.

export const EPSILON = 0.005;

export interface GridSnapshot {
  approvalStatus: string;
  totalDeposit:   number | null;
  overShort:      number | null;
}

export interface JournalLine {
  /** Debit amount on this line (0 if credit-side). */
  debit:   number;
  /** Credit amount on this line (0 if debit-side). */
  credit:  number;
  /** Optional metadata captured for diagnostics. Not used by invariants. */
  account?: string | null;
  comment?: string | null;
}

export interface JournalSnapshot {
  /** Sum of debits across all lines. */
  totalDebit:  number;
  /** Sum of credits across all lines. */
  totalCredit: number;
  lines:       JournalLine[];
}

export interface BalancedState {
  capturedAt: string;          // ISO timestamp
  grid:       GridSnapshot;
  journal:    JournalSnapshot;
}

export type InvariantCode =
  | 'B1_pre_balance'
  | 'B2_post_balance'
  | 'B3_delta_balance'
  | 'C1_status_approved'
  | 'C2_total_deposit_matches'
  | 'C3_strict_zero'
  | 'C4_deposit_line_materialised';

export interface InvariantViolation {
  code:    InvariantCode;
  message: string;
}

export interface InvariantCheckResult {
  ok:         boolean;
  violations: InvariantViolation[];
}

function near(a: number, b: number, eps = EPSILON): boolean {
  return Math.abs(a - b) <= eps;
}

/** Multiset diff keyed by (account, debit amount): returns the
 *  (account, debit) pairs that appear MORE times in `after` than in
 *  `before`. This is what powers C4.
 *
 *  Keying by account+amount (not amount alone) handles the common
 *  R365 healthy case where a deposit "swaps categories" — the same
 *  $484 moves from 47000 Tills Overage to 14200 Undeposited Funds.
 *  Total debits unchanged; composition changes. Account-aware diff
 *  correctly sees (14200, 484) as new.
 *
 *  For the phantom-shortage case (journal lines literally unchanged),
 *  the diff is empty → C4 fires. */
function newDebitLines(before: JournalLine[], after: JournalLine[]): Array<{ account: string; debit: number; count: number }> {
  const norm = (acc: string | null | undefined) => (acc ?? '(no-account)').toLowerCase().trim();
  const count = (lines: JournalLine[]) => {
    const m = new Map<string, { account: string; debit: number; count: number }>();
    for (const l of lines) {
      if (l.debit <= EPSILON) continue;
      const debit = Math.round(l.debit * 100) / 100;
      const account = norm(l.account);
      const k = `${account}|${debit}`;
      const ex = m.get(k);
      if (ex) ex.count += 1;
      else    m.set(k, { account, debit, count: 1 });
    }
    return m;
  };
  const bMap = count(before);
  const aMap = count(after);
  const out: Array<{ account: string; debit: number; count: number }> = [];
  for (const [k, v] of aMap) {
    const before = bMap.get(k)?.count ?? 0;
    const delta = v.count - before;
    if (delta > 0) out.push({ account: v.account, debit: v.debit, count: delta });
  }
  return out;
}

/**
 * Run all invariants. Pure function — fully unit-testable without R365.
 *
 * Inputs:
 *   before — state captured BEFORE type_deposit ran
 *   after  — state captured AFTER vision_approve completed + grid settled
 *   typedAmount — the deposit value the vision agent typed (= expectedDeposit
 *                 from the gate). Used by C2 and C4.
 *
 * Output: violations list. Empty list = all invariants hold; the commit
 * is safe to mark 'saved'. Any violation → auto_unapprove fires.
 */
export function checkInvariants(args: {
  before:      BalancedState;
  after:       BalancedState;
  typedAmount: number;
}): InvariantCheckResult {
  const { before, after, typedAmount } = args;
  const v: InvariantViolation[] = [];

  // ─ BALANCE ───────────────────────────────────────────────────────────────

  if (!near(before.journal.totalDebit, before.journal.totalCredit)) {
    v.push({
      code: 'B1_pre_balance',
      message: `pre-state journal unbalanced: debit=$${before.journal.totalDebit.toFixed(2)} credit=$${before.journal.totalCredit.toFixed(2)} (Δ $${(before.journal.totalDebit - before.journal.totalCredit).toFixed(2)}) — R365 was already in an inconsistent state before commit`,
    });
  }
  if (!near(after.journal.totalDebit, after.journal.totalCredit)) {
    v.push({
      code: 'B2_post_balance',
      message: `post-state journal unbalanced: debit=$${after.journal.totalDebit.toFixed(2)} credit=$${after.journal.totalCredit.toFixed(2)} (Δ $${(after.journal.totalDebit - after.journal.totalCredit).toFixed(2)}) — books no longer balance after the commit, catastrophic accounting error`,
    });
  }
  const deltaDebit  = after.journal.totalDebit  - before.journal.totalDebit;
  const deltaCredit = after.journal.totalCredit - before.journal.totalCredit;
  if (!near(deltaDebit, deltaCredit)) {
    v.push({
      code: 'B3_delta_balance',
      message: `journal change unbalanced: Δdebit=$${deltaDebit.toFixed(2)} ≠ Δcredit=$${deltaCredit.toFixed(2)} — the operation broke double-entry`,
    });
  }

  // ─ CONSISTENCY ───────────────────────────────────────────────────────────

  if (after.grid.approvalStatus.toLowerCase() !== 'approved') {
    v.push({
      code: 'C1_status_approved',
      message: `expected post-state grid status='Approved' — got '${after.grid.approvalStatus}'`,
    });
  }

  const totalDep = after.grid.totalDeposit ?? 0;
  if (!near(totalDep, typedAmount)) {
    v.push({
      code: 'C2_total_deposit_matches',
      message: `grid totalDeposit=$${totalDep.toFixed(2)} ≠ typed amount=$${typedAmount.toFixed(2)} (Δ $${(totalDep - typedAmount).toFixed(2)}) — typing did not propagate to the grid`,
    });
  }

  const overShort = after.grid.overShort ?? 0;
  if (!near(overShort, 0)) {
    v.push({
      code: 'C3_strict_zero',
      message: `grid overShort=$${overShort.toFixed(2)} ≠ $0 — strict-zero invariant violated, books do not close`,
    });
  }

  // C4 — Structural defense against phantom-shortage. The AFTER
  // journal must contain a debit-side line of magnitude ≈ typedAmount
  // on a DEPOSIT-MEANING account (e.g., "14200 Undeposited Funds"),
  // NOT on a shortage-meaning account ("47000 Tills Overage/Shortage").
  //
  // The 5/7 backend-PUT phantom signature: grid says totalDeposit=$X
  // but the journal has $X sitting in Tills Overage/Shortage instead
  // of in Undeposited Funds as a Deposit line. C4 differentiates by
  // account — passes when the deposit really is recorded as a deposit,
  // fails when the same amount is parked in a shortage account.
  //
  // Skipped only on a genuine no-cash day (typedAmount == 0).
  //
  // Why account-aware not "must be new": after a probeUnapprove + re-
  // approve cycle on a previously-clean row, the Deposit 1 line was
  // already in the journal (probeUnapprove doesn't remove journal
  // lines). So "new line" false-positives the re-approve case. The
  // signal that matters is WHERE the money is sitting, not whether
  // it just arrived.
  if (typedAmount > EPSILON) {
    const isShortageAcct = (acct: string | null | undefined, comment: string | null | undefined) => {
      const a = (acct ?? '').toLowerCase();
      const c = (comment ?? '').toLowerCase();
      return /47000|tills overage|tills shortage|over\W*\/\W*short/.test(a)
          || /over\W*\/\W*short/.test(c);
    };
    const depositMeaningLines = after.journal.lines.filter(l =>
      l.debit > EPSILON && !isShortageAcct(l.account, l.comment),
    );
    const matched = depositMeaningLines.find(l => near(l.debit, typedAmount));
    if (!matched) {
      // Look at where the typed amount IS sitting (likely a shortage
      // account, which is the phantom signature). Surface it for the
      // operator.
      const shortageMatches = after.journal.lines.filter(l =>
        l.debit > EPSILON && near(l.debit, typedAmount) && isShortageAcct(l.account, l.comment),
      );
      const detail = shortageMatches.length > 0
        ? `instead, $${typedAmount.toFixed(2)} is sitting in a shortage account: ${shortageMatches.map(l => `${l.account} (${l.comment ?? 'no comment'})`).join('; ')}`
        : `no debit-side line of that magnitude exists anywhere in the journal`;
      v.push({
        code: 'C4_deposit_line_materialised',
        message: `expected a debit-side journal line ≈ $${typedAmount.toFixed(2)} on a deposit-meaning account (e.g. 14200 Undeposited Funds) — ${detail}. Phantom-shortage signature: grid says the deposit was recorded but the journal has the money in the wrong account`,
      });
    }
  }

  return { ok: v.length === 0, violations: v };
}

/**
 * Format violations for the audit log + auto_unapprove reason field.
 * One line per violation, leading bullet, no trailing newline.
 */
export function formatViolations(violations: InvariantViolation[]): string {
  return violations.map(v => `• [${v.code}] ${v.message}`).join('\n');
}
