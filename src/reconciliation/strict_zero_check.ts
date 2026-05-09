// Strict-zero pre-check for the reconciliation approval endpoint.
//
// Travis's standing rule: the books must tie to the cent before we let the
// platform flip an R365 row to Approved. No 1% / $5 / $10 tolerance bands.
// "Refuse when uncertain."
//
// This module re-uses the same data sources as
// scripts/list-reconciliation-candidates.ts (Toast Neo4j, Mongo cash entries,
// per-bakery R365 collection) so the candidates list and the live gate
// agree on what "approvable" means. The candidates script intentionally
// uses looser bands for *previewing* — this gate uses strict equality.
//
// Inputs come from data already at rest (no Playwright); the production
// approval-gates.ts gate (with live R365 grid scraping) still runs inside
// approveDSSEntries via approveDSSEntries' own inner guards. This is
// defense-in-depth: refuse fast if the math we already have doesn't tie,
// before we burn a Playwright session.

import { query } from '../graph/driver.js';
import { getDb } from '../db/mongo.js';
import { getR365RowsInRange } from '../r365/store.js';
import { RESTAURANTS } from '../toast/client.js';
import { cashCollectionName } from '../bakery/cash_store.js';

const isoToBd = (iso: string) => Number(iso.replaceAll('-', ''));

const cents = (n: number) => Math.round(n * 100);

export interface StrictZeroResult {
  ok:                boolean;
  /** The deposit value the gate computes from Toast cash + entry adjustments.
   *  Use this (not the manager-typed totalDeposit) when calling approveDSSEntries
   *  so the R365 form matches the production cash formula to the cent. */
  expectedDeposit:   number | null;
  toastNet:          number | null;
  toastCash:         number | null;
  entryAdjustments:  number;
  r365Net:           number | null;
  r365Deposit:       number | null;
  r365OverShort:     number | null;
  reasonCode:
    | 'pass'
    | 'unmapped_location'
    | 'no_r365_row'
    | 'already_approved'
    | 'no_toast_data'
    | 'net_mismatch'
    | 'deposit_blank'
    | 'deposit_math'
    | 'overshort_nonzero';
  reason:            string;
}

interface PreloadedData {
  /** Toast netRevenue summed by (location, ISO date) */
  toastNet:    Map<string, number>;
  /** Toast cash-tender total summed by (location, ISO date) — pure CASH orders */
  toastCash:   Map<string, number>;
  /** Sum of cash-drawer entries excluding CASH_COLLECTED, by (location, ISO date) */
  entryAdj:    Map<string, number>;
}

/** Aggregate Toast net + cash + entry adjustments for a (date) range, all locations.
 *  Cheaper to load once for a multi-location bulk approve than per-row. */
export async function loadStrictZeroInputs(
  dateFrom: string,
  dateTo:   string,
): Promise<PreloadedData> {
  const startBd = isoToBd(dateFrom);
  const endBd   = isoToBd(dateTo);

  const [netRows, cashRows] = await Promise.all([
    query<{ location: string; bd: any; net: any }>(`
      MATCH (o:ToastOrder)
      WHERE o.businessDate >= $start AND o.businessDate <= $end
        AND coalesce(o.voided, false) = false
      RETURN o.locationName AS location, o.businessDate AS bd,
             sum(coalesce(o.netRevenue, 0)) AS net
    `, { start: startBd, end: endBd }),
    query<{ location: string; bd: any; cash: any }>(`
      MATCH (o:ToastOrder)
      WHERE o.businessDate >= $start AND o.businessDate <= $end
        AND coalesce(o.voided, false) = false
        AND size(o.paymentTypes) = 1 AND o.paymentTypes[0] = 'CASH'
      RETURN o.locationName AS location, o.businessDate AS bd,
             sum(coalesce(o.totalAmount, 0)) AS cash
    `, { start: startBd, end: endBd }),
  ]);

  const bdToIso = (bd: number) => {
    const s = String(bd);
    return `${s.slice(0,4)}-${s.slice(4,6)}-${s.slice(6,8)}`;
  };

  const toastNet  = new Map<string, number>();
  const toastCash = new Map<string, number>();
  for (const r of netRows) {
    const bd = Number(r.bd?.toNumber?.() ?? r.bd);
    toastNet.set(`${r.location}|${bdToIso(bd)}`, Number(r.net?.toNumber?.() ?? r.net ?? 0));
  }
  for (const r of cashRows) {
    const bd = Number(r.bd?.toNumber?.() ?? r.bd);
    toastCash.set(`${r.location}|${bdToIso(bd)}`, Number(r.cash?.toNumber?.() ?? r.cash ?? 0));
  }

  // Cash entry adjustments — same selector used by dss-workflow.ts:2838
  // (everything except CASH_COLLECTED, signed sum). Stored per-location in
  // Mongo so we iterate the RESTAURANTS map.
  const db     = await getDb();
  const fromBd = dateFrom.replaceAll('-', '');
  const toBd   = dateTo.replaceAll('-', '');
  const entryAdj = new Map<string, number>();
  for (const locName of Object.keys(RESTAURANTS)) {
    const col = db.collection(cashCollectionName(locName));
    const rows = await col.aggregate<{ _id: string; adj: number }>([
      { $match: { businessDate: { $gte: fromBd, $lte: toBd }, type: { $ne: 'CASH_COLLECTED' } } },
      { $group: { _id: '$businessDate', adj: { $sum: '$amount' } } },
    ]).toArray();
    for (const r of rows) {
      const bd = Number(r._id);
      entryAdj.set(`${locName}|${bdToIso(bd)}`, r.adj);
    }
  }

  return { toastNet, toastCash, entryAdj };
}

/** Evaluate a single (location, date) against the strict-zero gate using
 *  preloaded data. Pure, no I/O — call after loadStrictZeroInputs. */
export function strictZeroCheck(
  location: string,
  date:     string,
  inputs:   PreloadedData,
  r365Row:  {
    netSales:     number;
    totalDeposit: number;
    overShort:    number;
    status:       string;
  } | null,
): StrictZeroResult {
  const empty: Omit<StrictZeroResult, 'ok' | 'reasonCode' | 'reason'> = {
    expectedDeposit:  null,
    toastNet:         null,
    toastCash:        null,
    entryAdjustments: 0,
    r365Net:          r365Row?.netSales ?? null,
    r365Deposit:      r365Row?.totalDeposit ?? null,
    r365OverShort:    r365Row?.overShort ?? null,
  };

  if (!RESTAURANTS[location]) {
    return { ...empty, ok: false, reasonCode: 'unmapped_location',
      reason: `${location} is not in Toast RESTAURANTS map — cannot fetch POS data` };
  }
  if (!r365Row) {
    return { ...empty, ok: false, reasonCode: 'no_r365_row',
      reason: `No R365 row for ${location} ${date}` };
  }
  if (r365Row.status === 'Approved') {
    return { ...empty, ok: false, reasonCode: 'already_approved',
      reason: `Row already Approved in R365 — no action needed` };
  }

  const key   = `${location}|${date}`;
  const tNet  = inputs.toastNet.get(key) ?? null;
  const tCash = inputs.toastCash.get(key) ?? null;
  const eAdj  = inputs.entryAdj.get(key) ?? 0;

  empty.toastNet         = tNet;
  empty.toastCash        = tCash;
  empty.entryAdjustments = eAdj;

  if (tNet == null || tCash == null) {
    return { ...empty, ok: false, reasonCode: 'no_toast_data',
      reason: `No Toast data for ${location} ${date}` };
  }

  const expectedDeposit = tCash + eAdj;
  empty.expectedDeposit  = expectedDeposit;

  // STRICT-ZERO #1: Toast net === R365 net to the cent.
  if (cents(tNet) !== cents(r365Row.netSales)) {
    const diff = tNet - r365Row.netSales;
    return { ...empty, ok: false, reasonCode: 'net_mismatch',
      reason: `Toast net $${tNet.toFixed(2)} ≠ R365 net $${r365Row.netSales.toFixed(2)} ` +
              `(Δ=${diff >= 0 ? '+' : ''}$${diff.toFixed(2)}) — sources disagree, refuse to approve` };
  }

  // STRICT-ZERO #2: R365 deposit must be present.
  if ((r365Row.totalDeposit ?? 0) === 0) {
    return { ...empty, ok: false, reasonCode: 'deposit_blank',
      reason: `totalDeposit is zero/blank — manager has not entered the deposit` };
  }

  // STRICT-ZERO #3: production cash formula must agree with R365 deposit
  // to the cent. expected = Toast cashSales + signed entry adjustments.
  if (cents(expectedDeposit) !== cents(r365Row.totalDeposit)) {
    const diff = expectedDeposit - r365Row.totalDeposit;
    return { ...empty, ok: false, reasonCode: 'deposit_math',
      reason: `expected deposit $${expectedDeposit.toFixed(2)} ≠ actual $${r365Row.totalDeposit.toFixed(2)} ` +
              `(Δ=${diff >= 0 ? '+' : ''}$${diff.toFixed(2)}) — books don't tie to the cent` };
  }

  // STRICT-ZERO #4: manager recordedOS must be zero.
  if (Math.abs(r365Row.overShort ?? 0) >= 0.01) {
    return { ...empty, ok: false, reasonCode: 'overshort_nonzero',
      reason: `recordedOS=$${(r365Row.overShort ?? 0).toFixed(2)} — strict-zero requires 0` };
  }

  return { ...empty, ok: true, reasonCode: 'pass',
    reason: `all strict-zero gates pass (net $${tNet.toFixed(2)}, deposit $${expectedDeposit.toFixed(2)}, OS $0.00)` };
}

/** Convenience: evaluate strict-zero for one (location, date) end-to-end.
 *  Loads data, fetches the R365 row, runs the gate. Use the bulk path
 *  (loadStrictZeroInputs + getR365RowsInRange) when checking many at once. */
export async function checkLocationStrictZero(
  location: string,
  date:     string,
): Promise<StrictZeroResult> {
  const [inputs, r365Rows] = await Promise.all([
    loadStrictZeroInputs(date, date),
    getR365RowsInRange(date, date),
  ]);
  const r = r365Rows.find(r => r.location === location && r.date === date) || null;
  return strictZeroCheck(location, date, inputs,
    r ? { netSales: r.netSales, totalDeposit: r.totalDeposit ?? 0, overShort: r.overShort ?? 0, status: r.status } : null);
}
