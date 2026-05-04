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
import { dateToBusinessDate } from '../toast/ingest.js';
import {
  fetchDSSStatusMap,
  getDSSFormUrls,
  checkJournalEntryDirect,
} from './dss-workflow.js';

// ─── Public types ───────────────────────────────────────────────────────────

export type GateReasonCode =
  | 'pass'
  | 'net_mismatch'
  | 'journal_unbalanced'
  | 'coherence_variance'
  | 'broken_form'
  | 'no_dss_row'
  | 'no_toast_data'
  | 'unmapped_location';

export interface AccountingDiagnostics {
  // R365 side
  r365NetSales:           number | null;
  r365Deposit:            number | null;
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
  coherenceVariance:      number | null;   // |toastNet - fullDayDeposit - nonCashNet|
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

// ─── Toast accounting aggregation ───────────────────────────────────────────
//
// Mirrors the calculation in dss-workflow.ts runDSSWorkflow (lines 2429-2499).
// Pure function — no I/O, no side effects.

function aggregateToast(orders: ToastOrder[], cashEntries: ToastCashEntry[]): {
  net:                  number;
  totalTax:             number;
  fullDayCashPayments:  number;
  nonCashPayments:      number;
  entryAdjustments:     number;
} {
  let net                 = 0;
  let totalTax            = 0;
  let fullDayCashPayments = 0;
  let nonCashPayments     = 0;

  for (const order of orders) {
    for (const check of (order.checks ?? []) as any[]) {
      net      += Number(check.amount    ?? 0);
      totalTax += Number(check.taxAmount ?? 0);
      for (const payment of (check.payments ?? []) as any[]) {
        const type = String(payment.type ?? '').toUpperCase();
        const amt  = Number(payment.amount ?? 0);
        if (type === 'CASH') fullDayCashPayments += amt;
        else                 nonCashPayments     += amt;
      }
    }
  }

  let entryAdjustments = 0;
  for (const e of cashEntries as any[]) {
    entryAdjustments += Number(e.amount ?? 0);
  }

  return {
    net:                 cents(net),
    totalTax:            cents(totalTax),
    fullDayCashPayments: cents(fullDayCashPayments),
    nonCashPayments:     cents(nonCashPayments),
    entryAdjustments:    cents(entryAdjustments),
  };
}

// ─── R365 form-state probe ──────────────────────────────────────────────────
//
// Lifts the G1 guard pattern from saveDSSDeposits. Reads the DSS form via
// R365's internal /ServiceStack/DailySalesSummaries/{id} JSON endpoint.
// Returns transactionId + validationMessage; either being problematic means
// R365 itself reports the row as broken.

async function probeFormState(
  page:    Page,
  formUrl: string,
): Promise<{ transactionId: string | null; validationMessage: string | null }> {
  await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
  await page.waitForTimeout(2_500);
  const frame = page.frames().find(f => /DailySalesSummary/i.test(f.url()));
  if (!frame) return { transactionId: null, validationMessage: 'iframe did not load' };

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
    return { transactionId: null, validationMessage: (resp as any).__error };
  }
  const body = resp as any;
  const validationMessage = body?.validation?.validationMessage ?? null;
  const transactionId     = body?.transactionId ?? null;
  return { transactionId, validationMessage };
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

  // 1. R365 grid status (also gives us r365 net + deposit + approvalStatus)
  const grid = await fetchDSSStatusMap(opts.page, opts.date);
  const row  = grid.get(opts.location);
  if (!row) {
    return {
      ok:          false,
      reasonCode:  'no_dss_row',
      reason:      `No DSS row found in R365 grid for ${opts.location} on ${opts.date}`,
      diagnostics: diag,
    };
  }
  diag.r365NetSales       = cents(Number((row as any).totalDeposit !== undefined ? (row as any).netSales ?? 0 : 0)) || null;
  // fetchDSSStatusMap exposes only approvalStatus/totalDeposit/overShort.
  // We already pulled the grid; re-extract the netSales by reading the grid
  // payload. For simplicity, we trust fetchDSSStatusMap's totalDeposit and
  // re-read net via the form GET below.
  diag.r365Deposit        = cents(row.totalDeposit);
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

  // 2. R365 form GET — broken-row check + canonical r365 net (the form's
  //    transactionId is what SaveTransaction operates on; if null, do not click).
  const formUrls = await getDSSFormUrls(opts.page, opts.date);
  const formUrl  = formUrls.get(opts.location);
  if (!formUrl) {
    return {
      ok:          false,
      reasonCode:  'no_dss_row',
      reason:      `R365 form URL not found for ${opts.location} on ${opts.date}`,
      diagnostics: diag,
    };
  }
  const formState = await probeFormState(opts.page, formUrl);
  diag.r365TransactionId     = formState.transactionId;
  diag.r365ValidationMessage = formState.validationMessage;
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

  // 3. Journal D/C — must balance to the cent.
  //    checkJournalEntryDirect navigates the form + intercepts the
  //    GetTransactionDetails XHR; reuses the same code dss-workflow uses.
  const journal = await checkJournalEntryDirect(opts.page, formUrl);
  diag.journalDebit  = journal.debit;
  diag.journalCredit = journal.credit;
  if (journal.debit != null && journal.credit != null) {
    diag.journalVariance = cents(journal.debit - journal.credit);
  }
  if (journal.balanced !== true || journal.debit == null || journal.credit == null) {
    return {
      ok:          false,
      reasonCode:  'journal_unbalanced',
      reason:      journal.error
        ? `Journal check failed: ${journal.error}`
        : `Journal unbalanced: D ${journal.debit} vs C ${journal.credit} (Δ ${diag.journalVariance})`,
      diagnostics: diag,
    };
  }

  // 4. Toast accounting — pull orders + cash entries, aggregate per the
  //    same rules as runDSSWorkflow.
  let orders:      ToastOrder[]      = [];
  let cashEntries: ToastCashEntry[]  = [];
  try {
    const businessDate = String(dateToBusinessDate(new Date(opts.date)));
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

  // Non-cash payments are tax-inclusive in Toast; net sales are pre-tax.
  // Adjust non-cash to pre-tax so the coherence identity is on a single basis.
  const netToGrossRatio = t.net > 0 && (t.net + t.totalTax) > 0
    ? t.net / (t.net + t.totalTax)
    : 1;
  diag.nonCashNet     = cents(t.nonCashPayments * netToGrossRatio);
  diag.fullDayDeposit = cents(t.fullDayCashPayments + t.entryAdjustments);

  // ── GATE 1: Net sales match. R365 netSales we don't have here — pull from
  // the grid response we already used. fetchDSSStatusMap doesn't expose net,
  // so re-derive: r365Net = deposit + non-cash (pre-tax) iff coherence holds —
  // which is circular. Instead, read R365's form-side net via the form body
  // we already fetched. The /ServiceStack/DailySalesSummaries/{id} response
  // includes netSales in respBody.model. Re-fetch that field:
  const formBodyForNet = await opts.page.frames()
    .find(f => /DailySalesSummary/i.test(f.url()))
    ?.evaluate(async (id) => {
      const r = await fetch(`/ServiceStack/DailySalesSummaries/${id}`, {
        credentials: 'include',
        headers:     { Accept: 'application/json' },
      });
      if (!r.ok) return null;
      return await r.json();
    }, formUrl.split('/').pop()!).catch(() => null);

  const r365NetFromForm = formBodyForNet?.model?.NetSales
    ?? formBodyForNet?.model?.netSales
    ?? null;
  if (r365NetFromForm != null) {
    diag.r365NetSales         = cents(Number(r365NetFromForm));
    diag.netVarianceR365vsToast = cents(diag.r365NetSales - t.net);
  }

  if (diag.r365NetSales == null) {
    return {
      ok:          false,
      reasonCode:  'no_dss_row',
      reason:      'Could not read R365 NetSales from form — cannot validate net match',
      diagnostics: diag,
    };
  }
  if (diag.r365NetSales !== t.net) {
    return {
      ok:          false,
      reasonCode:  'net_mismatch',
      reason:      `Net sales mismatch — R365 $${diag.r365NetSales.toFixed(2)} vs Toast $${t.net.toFixed(2)} (Δ $${diag.netVarianceR365vsToast?.toFixed(2)})`,
      diagnostics: diag,
    };
  }

  // ── GATE 2: Coherence — Net === Deposit + NonCashNet (strict, no tolerance)
  diag.coherenceVariance = cents(t.net - diag.fullDayDeposit - diag.nonCashNet);
  if (diag.coherenceVariance !== 0) {
    return {
      ok:          false,
      reasonCode:  'coherence_variance',
      reason:      `Coherence: Net $${t.net.toFixed(2)} ≠ Deposit $${diag.fullDayDeposit.toFixed(2)} + Non-cash $${diag.nonCashNet.toFixed(2)} (Δ $${diag.coherenceVariance.toFixed(2)} unaccounted — likely cash tip-outs, gift cards, comps, or service charges not in either bucket)`,
      diagnostics: diag,
    };
  }

  // All four gates pass.
  return {
    ok:          true,
    reasonCode:  'pass',
    diagnostics: diag,
  };
}
