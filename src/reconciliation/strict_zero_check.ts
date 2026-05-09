// Strict-zero pre-check for the reconciliation approval endpoint.
//
// Travis's standing rule: the books must tie to the cent before we let the
// platform flip an R365 row to Approved. No 1% / $5 / $10 tolerance bands.
// "Refuse when uncertain."
//
// CRITICAL DESIGN POINT: this gate must use the SAME data path the
// dashboard uses to display "Expected Deposit", or it will refuse rows the
// operator sees as clean. The canonical calc lives in
// runDSSWorkflow (dss-workflow.ts:~2810):
//
//   • Net Sales        = Σ check.amount (over non-voided/deleted checks)
//   • Cash Payments    = Σ payment.amount where type='CASH' AND
//                        paymentStatus≠'VOIDED' — payment-level, NOT
//                        order-level. A split-tender order contributes its
//                        cash slice; a Toast-voided cash payment is excluded
//                        (matches Toast UI's Cash Drawer Report).
//   • Cash Adjustments = Σ amount of cash drawer entries with type≠'CASH_COLLECTED'
//   • Expected Deposit = Cash Payments + Cash Adjustments
//
// We hit Toast's API live for every (location, date) we're asked to approve.
// That's slower than reading Neo4j/Mongo, but it's the only way to guarantee
// the gate sees exactly what the dashboard sees. Caching is fine to add
// later but must invalidate when Toast posts new orders/entries.
//
// What we do NOT check:
//   • recordedOS (manager-typed drawer count). Per the data rulebook, R²=0.06
//     against any cash-flow feature — it's drawer-count noise, structurally
//     independent of the cash equation. Including it would refuse rows where
//     the cash equation ties cleanly but the manager mistyped the drawer.

import { fetchOrders, fetchCashEntries, RESTAURANTS } from '../toast/client.js';
import { getR365RowsInRange } from '../r365/store.js';
import { isoToBusinessDate } from '../toast/ingest.js';

const cents = (n: number) => Math.round(n * 100);

export interface StrictZeroResult {
  ok:                boolean;
  /** The deposit value the gate computes from Toast cashPayments + entry
   *  adjustments. The canonical approval path (runDSSCommitGraph) reads
   *  this via isApprovable's diagnostics and the vision agent types it
   *  into R365's Deposit1 field, triggering Kendo's dirty-check so the
   *  journal Deposit 1 line is created. */
  expectedDeposit:   number | null;
  toastNet:          number | null;
  toastCashPayments: number | null;
  entryAdjustments:  number;
  r365Net:           number | null;
  r365Deposit:       number | null;
  reasonCode:
    | 'pass'
    | 'unmapped_location'
    | 'no_r365_row'
    | 'already_approved'
    | 'toast_fetch_failed'
    | 'net_mismatch'
    | 'deposit_math';
  reason:            string;
}

/** Live calc of net + cash payments + entry adjustments for one
 *  (location, date) pair, using exactly the same logic as the dashboard's
 *  runDSSWorkflow. Throws on Toast API failures. */
async function fetchToastTotals(
  restaurantGuid: string,
  businessDate:   string,   // YYYYMMDD
): Promise<{ net: number; cashPayments: number; entryAdjustments: number }> {
  const [orders, cashEntries] = await Promise.all([
    fetchOrders(restaurantGuid, businessDate),
    fetchCashEntries(restaurantGuid, businessDate),
  ]);

  let net          = 0;
  let cashPayments = 0;
  for (const o of orders) {
    if ((o as any).voided || (o as any).deleted) continue;
    for (const c of o.checks) {
      if ((c as any).deleted) continue;
      net += c.amount || 0;
      for (const p of (c.payments || [])) {
        if ((p as any).paymentStatus === 'VOIDED') continue;
        if ((p as any).type === 'CASH') {
          cashPayments += (p as any).amount || 0;
        }
      }
    }
  }

  // Cash adjustments: every drawer entry except CASH_COLLECTED (already
  // counted inside per-order cash tender). Signed sum encodes PAY_OUT
  // (negative), CLOSE_OUT_OVERAGE (positive), CLOSE_OUT_SHORTAGE (negative),
  // CASH_IN (positive), CASH_OUT (negative).
  const entryAdjustments = cashEntries
    .filter(e => (e as any).type !== 'CASH_COLLECTED')
    .reduce((s, e) => s + ((e as any).amount || 0), 0);

  return {
    net:              Math.round(net * 100) / 100,
    cashPayments:     Math.round(cashPayments * 100) / 100,
    entryAdjustments: Math.round(entryAdjustments * 100) / 100,
  };
}

/** Evaluate strict-zero for one (location, date). Hits Toast API live. */
export async function checkLocationStrictZero(
  location: string,
  date:     string,
  r365Row?: { netSales: number; totalDeposit: number; status: string } | null,
): Promise<StrictZeroResult> {
  const empty: Omit<StrictZeroResult, 'ok' | 'reasonCode' | 'reason'> = {
    expectedDeposit:   null,
    toastNet:          null,
    toastCashPayments: null,
    entryAdjustments:  0,
    r365Net:           r365Row?.netSales     ?? null,
    r365Deposit:       r365Row?.totalDeposit ?? null,
  };

  const guid = RESTAURANTS[location];
  if (!guid) {
    return { ...empty, ok: false, reasonCode: 'unmapped_location',
      reason: `${location} is not in Toast RESTAURANTS map — cannot fetch POS data` };
  }

  // R365 row: fetch if not provided.
  let row = r365Row;
  if (row === undefined) {
    const rows = await getR365RowsInRange(date, date);
    const found = rows.find(r => r.location === location && r.date === date);
    row = found ? { netSales: found.netSales, totalDeposit: found.totalDeposit ?? 0, status: found.status } : null;
    empty.r365Net     = row?.netSales     ?? null;
    empty.r365Deposit = row?.totalDeposit ?? null;
  }
  if (!row) {
    return { ...empty, ok: false, reasonCode: 'no_r365_row',
      reason: `No R365 row for ${location} ${date}` };
  }
  if (row.status === 'Approved') {
    return { ...empty, ok: false, reasonCode: 'already_approved',
      reason: `Row already Approved in R365 — no action needed` };
  }

  // Live Toast — one API call per location.
  let totals: Awaited<ReturnType<typeof fetchToastTotals>>;
  try {
    totals = await fetchToastTotals(guid, String(isoToBusinessDate(date)));
  } catch (e: any) {
    return { ...empty, ok: false, reasonCode: 'toast_fetch_failed',
      reason: `Toast API failed for ${location} ${date}: ${e.message}` };
  }

  empty.toastNet          = totals.net;
  empty.toastCashPayments = totals.cashPayments;
  empty.entryAdjustments  = totals.entryAdjustments;

  const expectedDeposit = Math.round((totals.cashPayments + totals.entryAdjustments) * 100) / 100;
  empty.expectedDeposit  = expectedDeposit;

  // STRICT-ZERO #1: Toast net === R365 net to the cent.
  if (cents(totals.net) !== cents(row.netSales)) {
    const diff = totals.net - row.netSales;
    return { ...empty, ok: false, reasonCode: 'net_mismatch',
      reason: `Toast net $${totals.net.toFixed(2)} ≠ R365 net $${row.netSales.toFixed(2)} ` +
              `(Δ=${diff >= 0 ? '+' : ''}$${diff.toFixed(2)}) — sources disagree, refuse to approve` };
  }

  // STRICT-ZERO #2: if R365 already has a deposit posted, it must match the
  // production formula to the cent. If R365's deposit is blank, that's
  // EXACTLY the case the platform was built for — we'll type the
  // gate-computed expected value into R365 during the approve step.
  // Refusing on blank-deposit would make the platform refuse its own
  // primary use case.
  const r365Deposit = row.totalDeposit ?? 0;
  if (r365Deposit !== 0 && cents(expectedDeposit) !== cents(r365Deposit)) {
    const diff = expectedDeposit - r365Deposit;
    return { ...empty, ok: false, reasonCode: 'deposit_math',
      reason: `expected deposit $${expectedDeposit.toFixed(2)} ` +
              `(cash $${totals.cashPayments.toFixed(2)} ${totals.entryAdjustments >= 0 ? '+' : '−'} ` +
              `adj $${Math.abs(totals.entryAdjustments).toFixed(2)}) ` +
              `≠ R365 actual $${r365Deposit.toFixed(2)} ` +
              `(Δ=${diff >= 0 ? '+' : ''}$${diff.toFixed(2)}) — manager-typed deposit conflicts with Toast formula, ` +
              `refuse rather than overwrite` };
  }

  return { ...empty, ok: true, reasonCode: 'pass',
    reason: `all strict-zero gates pass (net $${totals.net.toFixed(2)}, deposit $${expectedDeposit.toFixed(2)})` };
}
