// Canonical Toast accounting aggregation.
//
// Single source of truth for the numbers both the runtime gate
// (`isApprovable` in approval-gates.ts) AND the dashboard preview (Step 2 of
// `runDSSWorkflow` in dss-workflow.ts) feed off. Previously the gate had its
// own copy and the dashboard rolled its own slightly different iteration —
// producing the 2026-05-13 Islamorada 5/5 UX bug where the dashboard's lenient
// coherence pass made the row look POST-able while the gate's strict Toast
// self-balance check refused with `coherence_variance`. Operator clicked
// Post on a green card and got an unexplained Refused.
//
// Pure function. No I/O. Safe to import from anywhere.
//
// Closed-loop identity (top-line) Toast must satisfy:
//
//   sum(payment.amount + payment.tipAmount) net of refunds
//     === sum(check.totalAmount)
//
// excluding voided checks (check.voided || check.deleted) and voided
// payments (payment.voidInfo present). Anything that doesn't reduce to $0
// after that is a real accounting anomaly — open tabs, data integrity gap,
// chargeback timing — and the gate refuses.

import type { ToastOrder, ToastCashEntry } from '../toast/client.js';

/** Half-cent epsilon, then round to nearest cent. Matches the strict-zero
 *  rule used across CAO reconciliation. */
export function cents(n: number): number {
  return Math.round(n * 100) / 100;
}

export interface ToastAggregation {
  net:                  number;  // sum(check.amount) — post-comp/discount items, excluding voided
  totalTax:             number;  // sum(check.taxAmount) on non-voided checks
  totalAmount:          number;  // sum(check.totalAmount) — full billed, excluding voided
  fullDayCashPayments:  number;  // CASH net of refunds (principal only, no tip)
  nonCashPayments:      number;  // non-CASH net of refunds (principal only, no tip)
  totalPayments:        number;  // sum(payment.amount) net of refunds, excluding voided
  totalTips:            number;  // sum(payment.tipAmount) on non-voided payments
  refundedTotal:        number;  // total refundAmount across non-voided payments
  voidedCheckAmount:    number;  // sum of check.amount on voided/deleted checks (not in `net`)
  voidedCheckCount:     number;
  voidedPaymentCount:   number;
  refundedPaymentCount: number;
  entryAdjustments:     number;  // sum(cashEntries.amount) — drawer adjustments + closeout overage/short
}

export function aggregateToast(
  orders:      ToastOrder[],
  cashEntries: ToastCashEntry[],
): ToastAggregation {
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

/** Convenience: signed coherence variance (collected − billed). Strict-zero
 *  passes when this is 0; any non-zero value is `coherence_variance`. */
export function coherenceVariance(agg: ToastAggregation): number {
  const collected = cents(agg.totalPayments + agg.totalTips);
  return cents(collected - agg.totalAmount);
}
