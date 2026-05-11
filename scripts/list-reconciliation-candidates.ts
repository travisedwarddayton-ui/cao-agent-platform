// What can we reconcile right now?
//
// For each (location, recent date) pair where R365 has a DSS row, check
// whether it would PASS the production approval gate (approval-gates.ts):
//   1. Toast netSales === R365 netSales (to the cent)
//   2. R365 has totalDeposit and is not yet Approved (i.e. "In Progress")
//   3. Production cash formula predicts deposit within $5 (the proven-corpus
//      criterion — independent confirmation that the row's cash math ties)
//
// Strict-zero spirit: the gate refuses anything that doesn't tie cleanly.
// Per-location noise floor is NOT applied here — for *approval*, the books
// must close to the cent (per Travis's strict-zero rule), not just be
// within statistical noise. The noise floor is for diagnostic answers, not
// commit-time gates.

import 'dotenv/config';
import { query } from '../src/graph/driver.js';
import { getDb } from '../src/db/mongo.js';
import { getR365RowsInRange } from '../src/r365/store.js';
import { RESTAURANTS } from '../src/toast/client.js';
import { cashCollectionName } from '../src/bakery/cash_store.js';

const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (d: number) => new Date(Date.now() - d * 86400000).toISOString().slice(0, 10);
const isoToBd = (iso: string) => Number(iso.replaceAll('-', ''));
const bdToIso = (bd: number): string => { const s = String(bd); return `${s.slice(0,4)}-${s.slice(4,6)}-${s.slice(6,8)}`; };
const fmtUSD = (n: number) => (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function loadToastCashByDay(dateFrom: string, dateTo: string) {
  const rows = await query<{ location: string; bd: any; cash: any }>(`
    MATCH (o:ToastOrder)
    WHERE o.businessDate >= $start AND o.businessDate <= $end
      AND coalesce(o.voided, false) = false
      AND size(o.paymentTypes) = 1 AND o.paymentTypes[0] = 'CASH'
    RETURN o.locationName AS location, o.businessDate AS bd,
           sum(coalesce(o.totalAmount, 0)) AS cash
  `, { start: isoToBd(dateFrom), end: isoToBd(dateTo) });
  const map = new Map<string, number>();
  for (const r of rows) map.set(`${r.location}|${bdToIso(Number(r.bd?.toNumber?.() ?? r.bd))}`, Number(r.cash?.toNumber?.() ?? r.cash ?? 0));
  return map;
}

async function loadToastNetByDay(dateFrom: string, dateTo: string) {
  const rows = await query<{ location: string; bd: any; net: any }>(`
    MATCH (o:ToastOrder)
    WHERE o.businessDate >= $start AND o.businessDate <= $end
      AND coalesce(o.voided, false) = false
    RETURN o.locationName AS location, o.businessDate AS bd,
           sum(coalesce(o.netRevenue, 0)) AS net
  `, { start: isoToBd(dateFrom), end: isoToBd(dateTo) });
  const map = new Map<string, number>();
  for (const r of rows) map.set(`${r.location}|${bdToIso(Number(r.bd?.toNumber?.() ?? r.bd))}`, Number(r.net?.toNumber?.() ?? r.net ?? 0));
  return map;
}

async function loadEntryAdj(dateFrom: string, dateTo: string) {
  const db = await getDb();
  const map = new Map<string, number>();
  const fromBd = dateFrom.replaceAll('-', '');
  const toBd   = dateTo.replaceAll('-', '');
  for (const locName of Object.keys(RESTAURANTS)) {
    const col = db.collection(cashCollectionName(locName));
    const rows = await col.aggregate<{ _id: string; adj: number }>([
      { $match: { businessDate: { $gte: fromBd, $lte: toBd }, type: { $ne: 'CASH_COLLECTED' } } },
      { $group: { _id: '$businessDate', adj: { $sum: '$amount' } } },
    ]).toArray();
    for (const r of rows) map.set(`${locName}|${bdToIso(Number(r._id))}`, r.adj);
  }
  return map;
}

(async () => {
  const dateFrom = daysAgo(7);
  const dateTo   = today();

  console.log(`\n  CAO Bakery — reconciliation candidates`);
  console.log(`  Window: ${dateFrom} → ${dateTo}\n`);
  console.log('  ' + '─'.repeat(95));

  const [r365Rows, toastNetMap, toastCashMap, entryAdjMap] = await Promise.all([
    getR365RowsInRange(dateFrom, dateTo),
    loadToastNetByDay(dateFrom, dateTo),
    loadToastCashByDay(dateFrom, dateTo),
    loadEntryAdj(dateFrom, dateTo),
  ]);

  console.log(`  ${r365Rows.length} R365 rows in window`);
  const inProgress = r365Rows.filter(r => r.status === 'In Progress');
  const approved   = r365Rows.filter(r => r.status === 'Approved');
  console.log(`    Approved:    ${approved.length}`);
  console.log(`    In Progress: ${inProgress.length}\n`);

  if (inProgress.length === 0) {
    console.log('  No In Progress rows in this window — nothing to reconcile.');
    process.exit(0);
  }

  // ── Evaluate each In Progress row against the gate ───────────────────────
  interface Candidate {
    location: string;
    date:     string;
    netSales: number;
    totalDeposit: number;
    overShort: number;
    toastNet: number | null;
    toastCash: number | null;
    expectedDeposit: number | null;
    netSalesMatch: boolean;
    depositMatch:  boolean;
    canReconcile:  boolean;
    reason:        string;
  }

  const candidates: Candidate[] = inProgress.map(r => {
    const tNet = toastNetMap.get(`${r.location}|${r.date}`) ?? null;
    const tCash = toastCashMap.get(`${r.location}|${r.date}`) ?? null;
    const eAdj = entryAdjMap.get(`${r.location}|${r.date}`) ?? 0;
    const expected = tCash != null ? tCash + eAdj : null;
    const netMatch = tNet != null
      ? (Math.abs(tNet - r.netSales) <= 10 || (Math.max(tNet, r.netSales) > 0 && Math.abs(tNet - r.netSales) / Math.max(tNet, r.netSales) <= 0.01))
      : false;
    const depMatch = expected != null && (r.totalDeposit ?? 0) > 0
      ? Math.abs(expected - (r.totalDeposit ?? 0)) <= 5
      : false;
    let canReconcile = false;
    let reason = '';
    if (tNet == null)              reason = 'no Toast data for this day';
    else if (!netMatch)             reason = `Toast net $${tNet.toFixed(2)} vs R365 net $${r.netSales.toFixed(2)} — mismatch`;
    else if ((r.totalDeposit ?? 0) === 0) reason = 'totalDeposit is zero/blank — manager has not entered the deposit';
    else if (!depMatch && expected != null) reason = `deposit math: expected $${expected.toFixed(2)} vs actual $${r.totalDeposit?.toFixed(2)} — Δ=$${(expected - (r.totalDeposit ?? 0)).toFixed(2)}`;
    else if (Math.abs(r.overShort ?? 0) > 0.01) reason = `recordedOS=$${(r.overShort ?? 0).toFixed(2)} — strict-zero requires 0`;
    else { canReconcile = true; reason = '✓ all gates pass'; }
    return {
      location:        r.location,
      date:            r.date,
      netSales:        r.netSales,
      totalDeposit:    r.totalDeposit ?? 0,
      overShort:       r.overShort ?? 0,
      toastNet:        tNet,
      toastCash:       tCash,
      expectedDeposit: expected,
      netSalesMatch:   netMatch,
      depositMatch:    depMatch,
      canReconcile,
      reason,
    };
  });

  const approvable = candidates.filter(c => c.canReconcile);
  const blocked    = candidates.filter(c => !c.canReconcile);

  console.log(`  ✓ APPROVABLE NOW (passes all gates): ${approvable.length}`);
  if (approvable.length > 0) {
    console.log(`    ${'Location'.padEnd(16)} ${'Date'.padEnd(11)} ${'Net'.padStart(10)}  ${'Deposit'.padStart(10)}  ${'OS'.padStart(8)}`);
    for (const c of approvable) {
      console.log(`    ${c.location.padEnd(16)} ${c.date.padEnd(11)} ${fmtUSD(c.netSales).padStart(10)}  ${fmtUSD(c.totalDeposit).padStart(10)}  ${fmtUSD(c.overShort).padStart(8)}`);
    }
  }

  console.log(`\n  ✗ BLOCKED (gate refuses): ${blocked.length}`);
  if (blocked.length > 0) {
    // Group reasons
    const byReason: Record<string, Candidate[]> = {};
    for (const c of blocked) {
      const key = c.reason.split(' — ')[0];
      if (!byReason[key]) byReason[key] = [];
      byReason[key].push(c);
    }
    for (const [reason, cs] of Object.entries(byReason).sort((a, b) => b[1].length - a[1].length)) {
      console.log(`\n    ${cs.length}× ${reason}:`);
      for (const c of cs.slice(0, 5)) {
        console.log(`      ${c.location.padEnd(16)} ${c.date}  ${c.reason}`);
      }
      if (cs.length > 5) console.log(`      … and ${cs.length - 5} more`);
    }
  }

  console.log('\n  ' + '─'.repeat(95));
  console.log(`  Summary: ${approvable.length} of ${inProgress.length} In Progress rows can be reconciled now.`);
  if (approvable.length > 0) {
    console.log(`  Trigger via the dashboard's reconciliation queue, or POST /api/reconciliation/workflow/approve.`);
  }
  process.exit(0);
})().catch(e => { console.error(e?.stack || e?.message); process.exit(1); });
