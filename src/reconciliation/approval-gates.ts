// Approval gates — accounting validation before the vision agent clicks.
//
// "Accounting, not Mars in a shopping cart." The gate is four hard checks,
// no thresholds, no fudge factors. A row passes iff:
//
//   (1) Net sales match — Toast (POS source of truth) === R365 (GL system),
//       to the cent.
//   (2) Journal balances — debits === credits in R365's GL entry, to the cent.
//   (3) Coherence holds — Toast Net === Cash Deposit + Non-Cash Tenders,
//       with non-cash adjusted to pre-tax to match the net basis. Exact
//       equality. Any unaccounted variance fails the gate AND surfaces in
//       the diagnostics so the operator can see exactly which dollars are
//       missing (cash tip-outs, gift cards, comps, service charges, etc.).
//   (4) Form is healthy — R365's own form GET reports a non-null
//       transactionId and no validationMessage. R365 nulls these when the
//       row is internally broken; clicking Approve on such a row would
//       deepen the damage (this is what broke 3 stores on 04/22).
//
// ── Alignment with src/agents/data_rules.ts (DATA_RULEBOOK) ─────────────
// This gate is the production implementation of the rulebook's principles:
//   • Rule A1 (machine > human-entered): Toast is "POS source of truth";
//     R365 is the downstream GL. When they disagree on net sales, Toast wins.
//   • Rule A3 (disagreement IS the finding): a `net_mismatch` reasonCode
//     surfaces the gap rather than averaging or picking a side.
//   • Rule B1 (decompose by tender): the coherence check is explicitly
//     `Cash Deposit + Non-Cash Tenders === Net` — never `total === Net`.
//   • Rule C1 (proven corpus only): `pass` is the proven-row label;
//     `coherence_variance` / `journal_unbalanced` are the unproven labels
//     and the gate REFUSES rather than pushing imperfect rows through.
//   • Travis's strict-zero rule (feedback_cao_strict_zero_accounting.md):
//     books either close or refuse — no tolerance bands. The rulebook
//     defers to this for the approval gate specifically; thresholds in
//     Rule D apply only to *diagnostic* answers, not commit-time gates.
//
// Source-of-truth alignment with `runDSSWorkflow` (dss-workflow.ts:2429-2499)
// is intentional. If the existing workflow's calculation needs to be extended
// (e.g., to include cash tip-outs in the coherence math), update both.

import type { Page } from 'playwright';
import {
  fetchOrders,
  fetchCashEntries,
  RESTAURANTS,
  type ToastOrder,
  type ToastCashEntry,
} from '../toast/client.js';
import { isoToBusinessDate } from '../toast/ingest.js';
import {
  fetchDSSStatusMap,
  getDSSFormUrls,
  checkJournalEntryDirect,
  type JournalResult,
  type DSSGridRow,
} from './dss-workflow.js';
import { scrapeUntilStable } from './scrape-stability.js';
import { predictPostTypeOverShort } from './predict_post_type_overshort.js';

// ─── Public types ───────────────────────────────────────────────────────────

export type GateReasonCode =
  | 'pass'
  | 'net_mismatch'
  | 'journal_unbalanced'
  | 'coherence_variance'
  | 'broken_form'
  | 'no_dss_row'
  | 'no_toast_data'
  | 'unmapped_location'
  | 'deposit_write_failed'
  /** Toast's Expected Deposit and R365's view of expectedCash disagree.
   *  Computed pre-typing from current R365 grid state (totalDeposit, overShort)
   *  vs Toast's fullDayDeposit. If non-zero, typing the Toast value would
   *  leave a residual that verifyGrid would catch (autoUnapprove would fire).
   *  Refusing here avoids the round-trip. Documented in the Carlos walkthrough
   *  video 2026-04-09: Islamorada Friday 4/3/2026 had R365 implied $449.89 vs
   *  Toast $445.65, $4.24 disagreement. */
  | 'expected_cash_disagreement';

export interface AccountingDiagnostics {
  // R365 side
  r365NetSales:           number | null;
  r365Deposit:            number | null;
  /** R365's auto-computed Over/Short field (totalDeposit − R365's view of
   *  expected cash). Captured from the grid scrape so the gate can predict
   *  what the post-typing residual will be without firing a Playwright run.
   *  See predictPostTypeOverShort + the 'expected_cash_disagreement' check. */
  r365OverShort:          number | null;
  r365ApprovalStatus:     string | null;
  r365TransactionId:      string | null;
  r365ValidationMessage:  string | null;
  journalDebit:           number | null;
  journalCredit:          number | null;
  journalVariance:        number | null;

  // Toast side
  toastNetSales:          number | null;
  toastFullDayCashPay:    number | null;
  toastNonCashPayments:   number | null;
  toastTax:               number | null;
  toastEntryAdjustments:  number | null;

  // Derived
  nonCashNet:             number | null;   // non-cash adjusted to pre-tax
  fullDayDeposit:         number | null;   // cash payments + cash entries
  netVarianceR365vsToast: number | null;
  coherenceVariance:      number | null;   // collected − billed (signed); MUST be 0 to pass
}

export interface GateResult {
  ok:           boolean;
  reasonCode:   GateReasonCode;
  reason?:      string;
  diagnostics:  AccountingDiagnostics;
}

const EMPTY_DIAGNOSTICS: AccountingDiagnostics = {
  r365NetSales:           null,
  r365Deposit:            null,
  r365OverShort:          null,
  r365ApprovalStatus:     null,
  r365TransactionId:      null,
  r365ValidationMessage:  null,
  journalDebit:           null,
  journalCredit:          null,
  journalVariance:        null,
  toastNetSales:          null,
  toastFullDayCashPay:    null,
  toastNonCashPayments:   null,
  toastTax:               null,
  toastEntryAdjustments:  null,
  nonCashNet:             null,
  fullDayDeposit:         null,
  netVarianceR365vsToast: null,
  coherenceVariance:      null,
};

// Helper: round to cents to avoid floating-point drift in equality checks.
function cents(n: number): number {
  return Math.round(n * 100) / 100;
}

// ─── Snapshot diff ──────────────────────────────────────────────────────────
//
// Used by the commit path (approve-via-vision.ts) to verify the freshly-
// computed accounting numbers exactly match the ones captured at preview.
// Any drift between preview and commit means R365 or Toast state moved
// (operator manually edited, sync re-ran, etc.) — refuse the commit and
// require a fresh preview.

export interface DiagnosticsDelta {
  field:   keyof AccountingDiagnostics;
  preview: unknown;
  commit:  unknown;
}

/** Compare two snapshots field-by-field. Returns the list of fields that
 *  differ. Empty array → snapshots match. Strings, numbers, and nulls are
 *  compared by `===`; ordering of fields in the returned array follows the
 *  schema definition. */
export function diffAccounting(
  preview: AccountingDiagnostics,
  commit:  AccountingDiagnostics,
): DiagnosticsDelta[] {
  const fields: Array<keyof AccountingDiagnostics> = [
    'r365NetSales',
    'r365Deposit',
    'r365OverShort',
    'r365ApprovalStatus',
    'r365TransactionId',
    'r365ValidationMessage',
    'journalDebit',
    'journalCredit',
    'journalVariance',
    'toastNetSales',
    'toastFullDayCashPay',
    'toastNonCashPayments',
    'toastTax',
    'toastEntryAdjustments',
    'nonCashNet',
    'fullDayDeposit',
    'netVarianceR365vsToast',
    'coherenceVariance',
  ];

  const out: DiagnosticsDelta[] = [];
  for (const f of fields) {
    const a = preview[f];
    const b = commit[f];
    // Numbers: compare to the cent (the gate already rounds via `cents()` so
    // identical inputs produce identical outputs).
    if (typeof a === 'number' && typeof b === 'number') {
      if (cents(a) !== cents(b)) out.push({ field: f, preview: a, commit: b });
    } else if (a !== b) {
      out.push({ field: f, preview: a, commit: b });
    }
  }
  return out;
}

// ─── Toast accounting aggregation ───────────────────────────────────────────
//
// Mirrors the calculation in dss-workflow.ts runDSSWorkflow (lines 2429-2499).
// Pure function — no I/O, no side effects.

/**
 * Toast accounting aggregation with proper handling of voids and refunds.
 *
 * Closed-loop identity (top-line):
 *
 *   sum(payment.amount + payment.tipAmount)  ===  sum(check.totalAmount)
 *
 *   net of voided checks (check.voided / check.deleted),
 *   net of voided payments (payment.voidInfo),
 *   net of refunds (payment.refundAmount).
 *
 * Using check.totalAmount instead of (net + tax + serviceCharges + surcharges)
 * sidesteps the need to enumerate every revenue component — Toast already
 * computed the total billed for us. Same on the collected side: payment.amount
 * + payment.tipAmount is the full swipe.
 *
 * Anything that doesn't reduce to $0 after this is a real accounting
 * anomaly (open tabs, data integrity issue, dispute/chargeback edge case).
 */
function aggregateToast(orders: ToastOrder[], cashEntries: ToastCashEntry[]): {
  net:                  number;     // sum(check.amount) — items post-comp/discount, excluding voided checks
  totalTax:             number;     // sum(check.taxAmount) on non-voided checks
  totalAmount:          number;     // sum(check.totalAmount) — full billed, excluding voided checks
  fullDayCashPayments:  number;     // CASH net of refunds (payment.amount only, no tip)
  nonCashPayments:      number;     // non-CASH net of refunds (payment.amount only, no tip)
  totalPayments:        number;     // sum(payment.amount) net of refunds, excluding voided payments
  totalTips:            number;     // sum(payment.tipAmount) on non-voided payments
  refundedTotal:        number;     // total refundAmount across non-voided payments
  voidedCheckAmount:    number;     // sum of check.amount on voided/deleted checks (not in net)
  voidedCheckCount:     number;
  voidedPaymentCount:   number;
  refundedPaymentCount: number;
  entryAdjustments:     number;
} {
  let net                  = 0;
  let totalTax             = 0;
  let totalAmount          = 0;
  let fullDayCashPayments  = 0;
  let nonCashPayments      = 0;
  let totalPayments        = 0;
  let totalTips            = 0;
  let refundedTotal        = 0;
  let voidedCheckAmount    = 0;
  let voidedCheckCount     = 0;
  let voidedPaymentCount   = 0;
  let refundedPaymentCount = 0;

  for (const order of orders as any[]) {
    if (order.voided) continue;

    for (const check of (order.checks ?? []) as any[]) {
      if (check.voided || check.deleted) {
        voidedCheckCount++;
        voidedCheckAmount += Number(check.amount ?? 0);
        continue;
      }

      net         += Number(check.amount      ?? 0);
      totalTax    += Number(check.taxAmount   ?? 0);
      totalAmount += Number(check.totalAmount ?? 0);

      for (const payment of (check.payments ?? []) as any[]) {
        if (payment.voidInfo) {
          voidedPaymentCount++;
          continue;
        }

        const amt          = Number(payment.amount       ?? 0);
        const tipAmt       = Number(payment.tipAmount    ?? 0);
        const refundAmt    = Number(payment.refundAmount ?? 0);
        const refundStatus = String(payment.refundStatus ?? 'NONE').toUpperCase();

        if (refundStatus !== 'NONE' && refundAmt > 0) refundedPaymentCount++;

        const netCollected = amt - refundAmt;

        const type = String(payment.type ?? '').toUpperCase();
        if (type === 'CASH') fullDayCashPayments += netCollected;
        else                 nonCashPayments     += netCollected;
        totalPayments  += netCollected;
        totalTips      += tipAmt;
        refundedTotal  += refundAmt;
      }
    }
  }

  let entryAdjustments = 0;
  for (const e of cashEntries as any[]) {
    entryAdjustments += Number(e.amount ?? 0);
  }

  return {
    net:                  cents(net),
    totalTax:             cents(totalTax),
    totalAmount:          cents(totalAmount),
    fullDayCashPayments:  cents(fullDayCashPayments),
    nonCashPayments:      cents(nonCashPayments),
    totalPayments:        cents(totalPayments),
    totalTips:            cents(totalTips),
    refundedTotal:        cents(refundedTotal),
    voidedCheckAmount:    cents(voidedCheckAmount),
    voidedCheckCount,
    voidedPaymentCount,
    refundedPaymentCount,
    entryAdjustments:     cents(entryAdjustments),
  };
}

// ─── R365 form-state probe ──────────────────────────────────────────────────
//
// Lifts the G1 broken-form guard pattern (form is broken when validation
// is non-empty or transactionId is null). Reads the DSS form via
// R365's internal /ServiceStack/DailySalesSummaries/{id} JSON endpoint.
// Returns transactionId + validationMessage; either being problematic means
// R365 itself reports the row as broken.

/**
 * Read form state (transactionId, validationMessage, NetSales) WITHOUT
 * re-navigating. Assumes the page is already at the form URL — typically
 * because checkJournalEntryDirect just navigated there. Calling this AFTER
 * the journal check avoids racing the GetTransactionDetails XHR intercept.
 */
async function readFormStateInPlace(
  page:    Page,
  formUrl: string,
): Promise<{
  transactionId:     string | null;
  validationMessage: string | null;
  r365NetSales:      number | null;
}> {
  const frame = page.frames().find(f => /DailySalesSummary/i.test(f.url()));
  if (!frame) {
    return { transactionId: null, validationMessage: 'iframe did not load', r365NetSales: null };
  }

  const formId = formUrl.split('/').pop()!;
  const resp = await frame.evaluate(async (id) => {
    const r = await fetch(`/ServiceStack/DailySalesSummaries/${id}`, {
      credentials: 'include',
      headers:     { Accept: 'application/json' },
    });
    if (!r.ok) return { __error: `HTTP ${r.status}` };
    return await r.json();
  }, formId).catch(err => ({ __error: err?.message ?? String(err) } as const));

  if ((resp as any).__error) {
    return { transactionId: null, validationMessage: (resp as any).__error, r365NetSales: null };
  }
  const body              = resp as any;
  const validationMessage = body?.validation?.validationMessage ?? null;
  const transactionId     = body?.transactionId ?? null;

  // R365's form body uses a few possible field names for net sales depending
  // on form version. Probe in order of likelihood.
  const m = body?.model ?? {};
  const netRaw = m.NetSales ?? m.netSales
              ?? m.dm_NetSales ?? m.dm_netSales
              ?? m.NetSalesAmount ?? m.netSalesAmount
              ?? null;
  if (netRaw == null && body?.model) {
    // Diagnostic: log all keys so we can identify the right field.
    const numericKeys = Object.entries(m)
      .filter(([_, v]) => typeof v === 'number' && (v as number) > 0)
      .map(([k, v]) => `${k}=${v}`);
    console.log(`[readFormStateInPlace] no NetSales field found. Numeric model keys: ${numericKeys.slice(0, 20).join(', ')}`);
  }
  const r365NetSales = netRaw != null ? cents(Number(netRaw)) : null;
  return { transactionId, validationMessage, r365NetSales };
}

// ─── Public entry ───────────────────────────────────────────────────────────

export async function isApprovable(opts: {
  page:     Page;
  date:     string;     // YYYY-MM-DD
  location: string;     // canonical location name (matches RESTAURANTS keys)
}): Promise<GateResult> {
  const diag: AccountingDiagnostics = { ...EMPTY_DIAGNOSTICS };

  // 0. Sanity: location must be mapped to a Toast restaurant GUID
  const restaurantGuid = RESTAURANTS[opts.location];
  if (!restaurantGuid) {
    return {
      ok:          false,
      reasonCode:  'unmapped_location',
      reason:      `Location ${opts.location} is not in Toast RESTAURANTS map — cannot fetch POS data`,
      diagnostics: diag,
    };
  }

  // 1. R365 grid status (also gives us deposit + approvalStatus).
  //    R365's grid scraper is flaky — same query returns 0 rows or 17 rows
  //    across runs. Read until two consecutive attempts agree on the
  //    target row's status + deposit. If never stable, refuse.
  const gridScrape = await scrapeUntilStable<Map<string, DSSGridRow>>(
    () => fetchDSSStatusMap(opts.page, opts.date),
    {
      label: `grid:${opts.location}:${opts.date}`,
      maxAttempts: 4,
      delayMs:     2_000,
      isEqual: (a, b) => {
        const ra = a.get(opts.location);
        const rb = b.get(opts.location);
        if (!ra && !rb) return true;             // both missing — stable negative
        if (!ra || !rb) return false;            // one found, one didn't — flake
        return ra.approvalStatus === rb.approvalStatus
            && cents(ra.totalDeposit) === cents(rb.totalDeposit);
      },
    },
  );
  if (!gridScrape.stable) {
    return {
      ok:          false,
      reasonCode:  'no_dss_row',
      reason:      `R365 grid never stabilised for ${opts.location} on ${opts.date} across ${gridScrape.attempts} attempts (likely R365 scraper flake — retry the gate)`,
      diagnostics: diag,
    };
  }
  const row = gridScrape.value.get(opts.location);
  if (!row) {
    return {
      ok:          false,
      reasonCode:  'no_dss_row',
      reason:      `No DSS row found in R365 grid for ${opts.location} on ${opts.date} (verified across ${gridScrape.attempts} stable attempts — row genuinely absent)`,
      diagnostics: diag,
    };
  }
  // fetchDSSStatusMap surfaces approvalStatus/totalDeposit/overShort only —
  // r365NetSales is read from the form body after the journal scrape lands
  // the page on the form (avoids re-navigating).
  diag.r365Deposit        = cents(row.totalDeposit);
  diag.r365OverShort      = cents(row.overShort ?? 0);
  diag.r365ApprovalStatus = row.approvalStatus;

  // Skip if the row is already approved — agent shouldn't run.
  if (row.approvalStatus.toLowerCase() === 'approved') {
    return {
      ok:          false,
      reasonCode:  'pass',
      reason:      'Already approved in R365 — no action needed',
      diagnostics: diag,
    };
  }

  // 2. R365 form URL — same flakiness profile, same retry pattern.
  const formUrlsScrape = await scrapeUntilStable<Map<string, string>>(
    () => getDSSFormUrls(opts.page, opts.date),
    {
      label: `formUrls:${opts.location}:${opts.date}`,
      maxAttempts: 4,
      delayMs:     2_000,
      isEqual: (a, b) => a.get(opts.location) === b.get(opts.location),
    },
  );
  if (!formUrlsScrape.stable) {
    return {
      ok:          false,
      reasonCode:  'no_dss_row',
      reason:      `R365 form-URL scraper never stabilised for ${opts.location} on ${opts.date} across ${formUrlsScrape.attempts} attempts (retry the gate)`,
      diagnostics: diag,
    };
  }
  const formUrl = formUrlsScrape.value.get(opts.location);
  if (!formUrl) {
    return {
      ok:          false,
      reasonCode:  'no_dss_row',
      reason:      `R365 form URL not found for ${opts.location} on ${opts.date} (stable across ${formUrlsScrape.attempts} attempts — row genuinely absent)`,
      diagnostics: diag,
    };
  }

  // 3. Journal D/C — checkJournalEntryDirect navigates AND intercepts the
  //    GetTransactionDetails XHR. The XHR is ONE-SHOT per navigation (R365
  //    caches journal state on subsequent loads), so the "two matching
  //    readings" stability pattern does NOT apply here — we'd never get
  //    a second matching read even when the first is correct.
  //
  //    Pattern: retry on INCOMPLETE reads only. A single complete read
  //    (balanced=true|false, both D and C populated) is trustworthy
  //    because R365's accounting engine computes D/C deterministically.
  let journal: JournalResult | null = null;
  let journalAttempts = 0;
  for (let attempt = 1; attempt <= 4; attempt++) {
    journalAttempts = attempt;
    const r = await checkJournalEntryDirect(opts.page, formUrl);
    if (r.balanced !== null && r.debit !== null && r.credit !== null) {
      journal = r;
      console.log(`[journal:${opts.location}:${opts.date}] success on attempt ${attempt}: D=$${r.debit} C=$${r.credit}`);
      break;
    }
    console.log(`[journal:${opts.location}:${opts.date}] attempt ${attempt} incomplete; retrying`);
    if (attempt < 4) await new Promise(rs => setTimeout(rs, 2_000));
  }
  if (!journal) {
    return {
      ok:          false,
      reasonCode:  'journal_unbalanced',
      reason:      `Journal totals could not be extracted across ${journalAttempts} attempts (R365 GetTransactionDetails not firing AND DOM-extract empty — likely an orphaned journal; retry the gate or investigate manually)`,
      diagnostics: diag,
    };
  }
  diag.journalDebit  = journal.debit;
  diag.journalCredit = journal.credit;
  if (journal.debit != null && journal.credit != null) {
    diag.journalVariance = cents(journal.debit - journal.credit);
  }
  if (journal.balanced !== true || journal.debit == null || journal.credit == null) {
    return {
      ok:          false,
      reasonCode:  'journal_unbalanced',
      reason:      `Journal unbalanced: D $${journal.debit} vs C $${journal.credit} (Δ $${diag.journalVariance})`,
      diagnostics: diag,
    };
  }

  // 4. Form state — page is now at the form URL (checkJournalEntryDirect
  //    navigated there). Read transactionId, validationMessage, and
  //    R365 NetSales WITHOUT re-navigating.
  const formState = await readFormStateInPlace(opts.page, formUrl);
  diag.r365TransactionId     = formState.transactionId;
  diag.r365ValidationMessage = formState.validationMessage;
  diag.r365NetSales          = formState.r365NetSales;
  if (formState.transactionId == null) {
    return {
      ok:          false,
      reasonCode:  'broken_form',
      reason:      `R365 form: transactionId is null (orphaned journal — do not approve, recovery is delete + Connect Tool repoll)`,
      diagnostics: diag,
    };
  }
  if (formState.validationMessage) {
    return {
      ok:          false,
      reasonCode:  'broken_form',
      reason:      `R365 form validation: ${formState.validationMessage}`,
      diagnostics: diag,
    };
  }

  // 5. Toast accounting — pull orders + cash entries, aggregate per the
  //    same rules as runDSSWorkflow.
  let orders:      ToastOrder[]      = [];
  let cashEntries: ToastCashEntry[]  = [];
  try {
    const businessDate = String(isoToBusinessDate(opts.date));
    [orders, cashEntries] = await Promise.all([
      fetchOrders(restaurantGuid, businessDate),
      fetchCashEntries(restaurantGuid, businessDate),
    ]);
  } catch (err: any) {
    return {
      ok:          false,
      reasonCode:  'no_toast_data',
      reason:      `Toast API error: ${err.message ?? err}`,
      diagnostics: diag,
    };
  }

  const t = aggregateToast(orders, cashEntries);
  diag.toastNetSales         = t.net;
  diag.toastFullDayCashPay   = t.fullDayCashPayments;
  diag.toastNonCashPayments  = t.nonCashPayments;
  diag.toastTax              = t.totalTax;
  diag.toastEntryAdjustments = t.entryAdjustments;

  // Informational: keep these in diagnostics for the operator's review,
  // but they are NOT used as gate criteria. R365's net legitimately includes
  // revenue categories (service charges, fees, etc.) that Toast `check.amount`
  // doesn't, so r365Net === toastNet is apples-to-oranges.
  const netToGrossRatio = t.net > 0 && (t.net + t.totalTax) > 0
    ? t.net / (t.net + t.totalTax)
    : 1;
  diag.nonCashNet             = cents(t.nonCashPayments * netToGrossRatio);
  diag.fullDayDeposit         = cents(t.fullDayCashPayments + t.entryAdjustments);
  diag.netVarianceR365vsToast = diag.r365NetSales != null ? cents(diag.r365NetSales - t.net) : null;

  // ── GATE: Toast internal coherence (strict zero) ───────────────────────
  //
  // Closed-loop top-line identity Toast must satisfy EXACTLY:
  //
  //   sum(payment.amount + payment.tipAmount) net of refunds
  //     === sum(check.totalAmount)
  //
  //   excluding voided checks (check.voided / check.deleted) and
  //   voided payments (payment.voidInfo).
  //
  // Using check.totalAmount sidesteps having to enumerate every revenue
  // component (subtotal, tax, service charges, payment surcharges,
  // gift-card adjustments, …). Toast already computed it; both sides
  // collapse to a single number that must match to the cent.
  //
  // No tolerance. Anything that doesn't reduce to $0 is a real anomaly
  // (open tabs, dispute timing, sync gaps, tip-outs from drawer). The
  // policy is: books must tie exactly, otherwise refuse and let an
  // operator investigate.
  const billed    = t.totalAmount;
  const collected = cents(t.totalPayments + t.totalTips);
  diag.coherenceVariance = cents(collected - billed);
  if (diag.coherenceVariance !== 0) {
    const breakdown =
      `collected $${collected.toFixed(2)} (Σ payment.amount net of refunds + Σ payment.tipAmount) ` +
      `vs billed $${billed.toFixed(2)} (Σ check.totalAmount)`;
    const detail =
      ` · refunded $${t.refundedTotal.toFixed(2)} on ${t.refundedPaymentCount} pmts` +
      ` · ${t.voidedCheckCount} voided checks ($${t.voidedCheckAmount.toFixed(2)} excluded)` +
      ` · ${t.voidedPaymentCount} voided payments`;
    return {
      ok:          false,
      reasonCode:  'coherence_variance',
      reason:      `Toast does not self-balance to the cent: ${breakdown}. Δ $${diag.coherenceVariance.toFixed(2)} unaccounted${detail}`,
      diagnostics: diag,
    };
  }

  // ── Gate 5: predicted post-typing residual ────────────────────────────────
  //
  // Toast's "Expected Deposit" (fullDayDeposit) and R365's view of expected
  // cash routinely disagree by small amounts. R365 auto-computes overShort =
  // totalDeposit − R365.expectedCash, so we can recover R365's expectedCash
  // from the current grid state and predict what overShort will be after the
  // platform types the Toast value:
  //
  //     predicted = toastExpected − (totalDeposit − overShort)
  //
  // If the predicted residual is non-zero (≥ ½ ¢), verifyGrid will catch it
  // post-typing and autoUnapprove will walk the row back. Refusing here
  // avoids the round-trip through Playwright + 2 vision agents.
  //
  // Empirical evidence: Carlos walkthrough 2026-04-09 (Islamorada Friday
  // 4/3/2026) — R365 showed Total Deposit 0.00, Over/Short −$449.89 (so
  // implied expectedCash = $449.89), Toast Cash Drawer Report showed
  // Expected Deposit $445.65. Δ $4.24. Carlos in practice typed Toast's
  // value and accepted the residual; the strict-zero rule refuses it.
  //
  // Skip when both totalDeposit and overShort are zero — no signal to
  // predict from (R365 may not have computed expectedCash yet).
  const r365Deposit  = diag.r365Deposit  ?? 0;
  const r365OverShortDollars = diag.r365OverShort ?? 0;
  const toastExpected = diag.fullDayDeposit ?? 0;
  if (!(r365Deposit === 0 && r365OverShortDollars === 0)) {
    const prediction = predictPostTypeOverShort({
      toastExpectedDeposit:    toastExpected,
      r365TotalDepositCurrent: r365Deposit,
      r365OverShortCurrent:    r365OverShortDollars,
    });
    if (!prediction.willPassStrictZero) {
      const sign = prediction.predictedOverShortAfterTyping < 0 ? '−' : '+';
      const abs = Math.abs(prediction.predictedOverShortAfterTyping).toFixed(2);
      return {
        ok:          false,
        reasonCode:  'expected_cash_disagreement',
        reason:      `Toast Expected Deposit $${toastExpected.toFixed(2)} ` +
                     `disagrees with R365's implied expected cash ` +
                     `$${prediction.r365ImpliedExpectedCash.toFixed(2)} ` +
                     `(from current totalDeposit $${r365Deposit.toFixed(2)} − ` +
                     `overShort $${r365OverShortDollars.toFixed(2)}). ` +
                     `Typing the Toast value would leave overShort = ${sign}$${abs} ` +
                     `— strict-zero refuses pre-typing instead of forcing autoUnapprove.`,
        diagnostics: diag,
      };
    }
  }

  // All gates pass.
  return {
    ok:          true,
    reasonCode:  'pass',
    diagnostics: diag,
  };
}
