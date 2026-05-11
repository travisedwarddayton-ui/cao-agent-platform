// Per-location empirical noise floor from the PRODUCTION cash formula.
//
// Travis's framing 2026-05-09: "We have the historical data, we have the
// approved reconciliation, therefore you should know the rules — once you
// know the rules build it."
//
// The rule was already known — `expectedDeposit = cashSales + signed_entry_adjustments`
// is implemented in dss-workflow.ts:2838 and has been validated against
// real bank deposits by Carlos. The earlier version of this script ran a
// regression and got R²=0.40 with physically-wrong coefficients; that was
// the wrong question. The right question is: GIVEN the production formula,
// what's the per-location empirical noise floor?
//
// Approach: for each Approved+deposited row, compute the production formula's
// predicted deposit, residual = predicted − actual. Per-location:
//   σ_residual = empirical noise floor for that store
//   signal threshold = 2σ
//   confidence tier = derived from σ relative to chain-wide
//
// This output drives agent reasoning via `get_cash_rule(location)`.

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
const fmtUSD = (n: number) => (n < 0 ? '-$' : ' $') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const mean = (xs: number[]) => xs.length ? xs.reduce((a,b)=>a+b,0)/xs.length : 0;
const stdev = (xs: number[]) => { if (xs.length<2) return 0; const m=mean(xs); return Math.sqrt(xs.reduce((a,b)=>a+(b-m)**2,0)/(xs.length-1)); };

// ─── Tiny linear-algebra layer (closed-form OLS) ─────────────────────────────
function transpose(M: number[][]): number[][] {
  return M[0].map((_, j) => M.map(row => row[j]));
}
function matMul(A: number[][], B: number[][]): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < A.length; i++) {
    out[i] = [];
    for (let j = 0; j < B[0].length; j++) {
      let s = 0;
      for (let k = 0; k < B.length; k++) s += A[i][k] * B[k][j];
      out[i][j] = s;
    }
  }
  return out;
}
function matVec(A: number[][], v: number[]): number[] {
  return A.map(row => row.reduce((s, a, j) => s + a * v[j], 0));
}
/** Gauss-Jordan inverse for small symmetric PD matrices. */
function inverse(M: number[][]): number[][] {
  const n = M.length;
  const A = M.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let i = 0; i < n; i++) {
    // Pivot — find largest absolute value in column i
    let maxRow = i;
    for (let k = i + 1; k < n; k++) if (Math.abs(A[k][i]) > Math.abs(A[maxRow][i])) maxRow = k;
    [A[i], A[maxRow]] = [A[maxRow], A[i]];
    const pivot = A[i][i];
    if (Math.abs(pivot) < 1e-12) throw new Error('singular matrix at column ' + i);
    for (let j = 0; j < 2 * n; j++) A[i][j] /= pivot;
    for (let k = 0; k < n; k++) {
      if (k === i) continue;
      const f = A[k][i];
      for (let j = 0; j < 2 * n; j++) A[k][j] -= f * A[i][j];
    }
  }
  return A.map(row => row.slice(n));
}
function olsFit(X: number[][], y: number[], ridge = 0.001): { coef: number[]; predict: (x: number[]) => number; r2: number } {
  // Ridge-stabilised normal equations: (X'X + λI)^-1 X'y. Tiny ridge term
  // keeps the matrix invertible when columns are near-collinear without
  // materially biasing the fit. We don't penalise the intercept (column 0).
  const Xt = transpose(X);
  const XtX = matMul(Xt, X);
  for (let i = 1; i < XtX.length; i++) XtX[i][i] += ridge;
  const XtY = matVec(Xt, y);
  const beta = matVec(inverse(XtX), XtY);
  const yMean = mean(y);
  const ssTot = y.reduce((s, v) => s + (v - yMean) ** 2, 0);
  const yHat = X.map(row => row.reduce((s, x, j) => s + x * beta[j], 0));
  const ssRes = y.reduce((s, v, i) => s + (v - yHat[i]) ** 2, 0);
  const r2 = 1 - ssRes / ssTot;
  return { coef: beta, predict: (x: number[]) => x.reduce((s, v, j) => s + v * beta[j], 0), r2 };
}

// ─── Toast feature loaders ───────────────────────────────────────────────────
async function loadToastFeatures(dateFrom: string, dateTo: string) {
  // Per-order rollup with full tender + tax + tip + diningOption breakdown.
  // We need the cash-only revenue, the cash-only tax, the cash-only tip,
  // and the credit-tender tip (which still goes through the drawer if it's
  // a cash tip on a credit order).
  const rows = await query<any>(`
    MATCH (o:ToastOrder)
    WHERE o.businessDate >= $start AND o.businessDate <= $end
      AND coalesce(o.voided, false) = false
    WITH o,
         (size(o.paymentTypes) = 1 AND o.paymentTypes[0] = 'CASH')      AS pureCash,
         (size(o.paymentTypes) = 1 AND o.paymentTypes[0] <> 'CASH')     AS pureCredit,
         (size(o.paymentTypes) > 1)                                      AS mixed
    RETURN o.locationName AS location,
           o.businessDate AS bd,
           // Cash totals — pure-CASH orders only (where ALL payments were cash)
           sum(CASE WHEN pureCash   THEN coalesce(o.totalAmount, 0) ELSE 0 END) AS cashTotal,
           sum(CASE WHEN pureCash   THEN coalesce(o.netRevenue,  0) ELSE 0 END) AS cashRevenue,
           sum(CASE WHEN pureCash   THEN coalesce(o.taxAmount,   0) ELSE 0 END) AS cashTax,
           sum(CASE WHEN pureCash   THEN coalesce(o.tipAmount,   0) ELSE 0 END) AS cashTip,
           // Credit totals — for context
           sum(CASE WHEN pureCredit THEN coalesce(o.totalAmount, 0) ELSE 0 END) AS creditTotal,
           sum(CASE WHEN pureCredit THEN coalesce(o.tipAmount,   0) ELSE 0 END) AS creditTip,
           // Mixed totals — neither pure-cash nor pure-credit
           sum(CASE WHEN mixed      THEN coalesce(o.totalAmount, 0) ELSE 0 END) AS mixedTotal,
           // Discounts (refunds/comps that may reduce expected deposit)
           sum(coalesce(o.discountAmount, 0)) AS discountTotal,
           count(o)                           AS orderCount,
           count(CASE WHEN pureCash THEN 1 END) AS cashOrderCount
  `, { start: isoToBd(dateFrom), end: isoToBd(dateTo) });

  const map = new Map<string, any>();
  for (const r of rows) {
    const date = bdToIso(Number(r.bd?.toNumber?.() ?? r.bd));
    map.set(`${r.location}|${date}`, {
      cashTotal:    Number(r.cashTotal?.toNumber?.() ?? r.cashTotal ?? 0),
      cashRevenue:  Number(r.cashRevenue?.toNumber?.() ?? r.cashRevenue ?? 0),
      cashTax:      Number(r.cashTax?.toNumber?.() ?? r.cashTax ?? 0),
      cashTip:      Number(r.cashTip?.toNumber?.() ?? r.cashTip ?? 0),
      creditTotal:  Number(r.creditTotal?.toNumber?.() ?? r.creditTotal ?? 0),
      creditTip:    Number(r.creditTip?.toNumber?.() ?? r.creditTip ?? 0),
      mixedTotal:   Number(r.mixedTotal?.toNumber?.() ?? r.mixedTotal ?? 0),
      discountTotal: Number(r.discountTotal?.toNumber?.() ?? r.discountTotal ?? 0),
      orderCount:   Number(r.orderCount?.toNumber?.() ?? r.orderCount ?? 0),
      cashOrderCount: Number(r.cashOrderCount?.toNumber?.() ?? r.cashOrderCount ?? 0),
    });
  }
  return map;
}

async function loadCashDrawerFeatures(dateFrom: string, dateTo: string) {
  const db = await getDb();
  const map = new Map<string, any>();
  const fromBd = dateFrom.replaceAll('-', '');
  const toBd   = dateTo.replaceAll('-', '');
  for (const locName of Object.keys(RESTAURANTS)) {
    const col = db.collection(cashCollectionName(locName));
    const rows = await col.aggregate<any>([
      { $match: { businessDate: { $gte: fromBd, $lte: toBd } } },
      { $group: {
        _id: '$businessDate',
        // Production-formula entry adjustments — signed sum of every cash
        // entry whose type is NOT CASH_COLLECTED. Matches dss-workflow.ts:2838.
        entryAdjustments: { $sum: { $cond: [{ $ne: ['$type', 'CASH_COLLECTED'] }, '$amount', 0] } },
        // Individual breakdowns kept for diagnostic visibility.
        payOut:           { $sum: { $cond: [{ $eq: ['$type', 'PAY_OUT'] }, '$amount', 0] } },
        closeoutOverage:  { $sum: { $cond: [{ $eq: ['$type', 'CLOSE_OUT_OVERAGE'] }, '$amount', 0] } },
        closeoutShortage: { $sum: { $cond: [{ $eq: ['$type', 'CLOSE_OUT_SHORTAGE'] }, '$amount', 0] } },
        noSaleCount:      { $sum: { $cond: [{ $eq: ['$type', 'NO_SALE'] }, 1, 0] } },
      } },
    ]).toArray();
    for (const r of rows) {
      const date = bdToIso(Number(r._id));
      map.set(`${locName}|${date}`, {
        entryAdjustments: r.entryAdjustments,            // SIGNED — used by production formula
        payOut:           Math.abs(r.payOut),            // diagnostic
        closeoutOverage:  r.closeoutOverage,             // diagnostic
        closeoutShortage: Math.abs(r.closeoutShortage),  // diagnostic
        noSaleCount:      r.noSaleCount,
      });
    }
  }
  return map;
}

// ─── Main analysis ───────────────────────────────────────────────────────────
(async () => {
  const dateFrom = daysAgo(60);
  const dateTo   = today();

  console.log(`\n  Per-location empirical noise floor from production cash formula`);
  console.log(`  Formula: expectedDeposit = Toast cashSales + signed entry-adjustments`);
  console.log(`           (matches dss-workflow.ts:2838, validated against real bank deposits)`);
  console.log(`  Window:  ${dateFrom} → ${dateTo}`);
  console.log('  ' + '─'.repeat(85));

  const [r365, toastF, drawerF] = await Promise.all([
    getR365RowsInRange(dateFrom, dateTo),
    loadToastFeatures(dateFrom, dateTo),
    loadCashDrawerFeatures(dateFrom, dateTo),
  ]);

  // ── Apply production formula to every Approved+deposited row ─────────────
  interface Row { location: string; date: string; expected: number; actual: number; residual: number; recordedOS: number; }
  const rows: Row[] = [];
  for (const r of r365) {
    if (r.status !== 'Approved') continue;
    if (r.totalDeposit == null) continue;
    const t = toastF.get(`${r.location}|${r.date}`);
    if (!t || t.cashTotal === 0) continue;
    const d = drawerF.get(`${r.location}|${r.date}`) ?? { entryAdjustments: 0 };
    const expected = t.cashTotal + d.entryAdjustments;
    rows.push({
      location:   r.location,
      date:       r.date,
      expected,
      actual:     r.totalDeposit,
      residual:   expected - r.totalDeposit,
      recordedOS: r.overShort ?? 0,
    });
  }
  console.log(`\n📊 Sample size: ${rows.length} (location, date) rows`);

  if (rows.length < 50) {
    console.log('  Insufficient data.');
    process.exit(1);
  }

  // ── Chain-wide stats on the production formula ────────────────────────────
  const allResid = rows.map(r => r.residual);
  console.log(`\n📊 Chain-wide production-formula residuals:`);
  console.log(`   mean residual:     ${fmtUSD(mean(allResid))}    (≈ 0 → formula is unbiased on average)`);
  console.log(`   stdev (σ):         ${fmtUSD(stdev(allResid))}    (the empirical noise floor)`);
  console.log(`   median:            ${fmtUSD(allResid.sort((a,b)=>a-b)[Math.floor(allResid.length/2)])}`);
  const tied = rows.filter(r => Math.abs(r.residual) < 5).length;
  console.log(`   |residual| < $5:   ${tied}/${rows.length} = ${(tied/rows.length*100).toFixed(1)}%   (proven corpus)`);
  console.log(`   |residual| < $50:  ${rows.filter(r=>Math.abs(r.residual)<50).length}/${rows.length} = ${(rows.filter(r=>Math.abs(r.residual)<50).length/rows.length*100).toFixed(1)}%`);

  // ── Per-location noise floor ─────────────────────────────────────────────
  const byLoc = new Map<string, Row[]>();
  for (const r of rows) {
    if (!byLoc.has(r.location)) byLoc.set(r.location, []);
    byLoc.get(r.location)!.push(r);
  }
  console.log(`\n📊 PER-LOCATION noise floors (sorted by σ):`);
  console.log(`   ${'Location'.padEnd(16)} ${'n'.padStart(4)}  ${'σ residual'.padStart(11)}  ${'σ recOS'.padStart(9)}  ${'tied %'.padStart(7)}  signal threshold (2σ)`);
  const perLoc: any[] = [];
  for (const [loc, locRows] of byLoc) {
    if (locRows.length < 5) continue;
    const lresid    = locRows.map(r => r.residual);
    const lrecOS    = locRows.map(r => r.recordedOS);
    const lsigma    = stdev(lresid);
    const recSigma  = stdev(lrecOS);
    const ltied     = locRows.filter(r => Math.abs(r.residual) < 5).length;
    perLoc.push({ location: loc, n: locRows.length, residSigma: lsigma, recordedOSSigma: recSigma, tiedPct: ltied / locRows.length, signalThresholdUSD: Math.round(2 * lsigma) });
  }
  perLoc.sort((a, b) => a.residSigma - b.residSigma);
  for (const p of perLoc) {
    console.log(`   ${p.location.padEnd(16)} ${p.n.toString().padStart(4)}  ${fmtUSD(p.residSigma).padStart(11)}  ${fmtUSD(p.recordedOSSigma).padStart(9)}  ${(p.tiedPct*100).toFixed(0).padStart(6)}%  ±$${p.signalThresholdUSD}`);
  }

  // ── Skip the regression — keep the script ending lightweight ─────────────
  // (The regression-based approach was the wrong question; the production
  // formula IS the rule. Per-location σ is what we need.)
  const out = {
    fittedAt:    new Date().toISOString(),
    windowDays:  Math.round((Date.parse(dateTo) - Date.parse(dateFrom)) / 86400000),
    sampleSize:  rows.length,
    formula:     'expectedDeposit = Toast cashSales + signed entry-adjustments (PAY_OUT/CLOSE_OUT_*/CASH_IN/OUT, excluding CASH_COLLECTED)',
    formulaSource: 'dss-workflow.ts:2838 — production DSS reconciliation, validated against real bank deposits',
    chainwide: {
      meanResidualUSD:           +mean(allResid).toFixed(2),
      sigmaUSD:                  +stdev(allResid).toFixed(2),
      provenCorpusPct:           +(tied / rows.length).toFixed(3),
      managerRecordedOSSigmaUSD: +stdev(rows.map(r => r.recordedOS)).toFixed(2),
    },
    perLocation: perLoc.map(p => ({
      location:                   p.location,
      rowsFitted:                 p.n,
      noiseFloorUSD:              +p.residSigma.toFixed(0),
      managerRecordedOSSigmaUSD:  +p.recordedOSSigma.toFixed(0),
      provenCorpusPct:            +p.tiedPct.toFixed(3),
      signalThresholdUSD:         p.signalThresholdUSD,
      confidence:
        p.residSigma <= 80   ? 'high'
        : p.residSigma <= 200 ? 'moderate'
        : 'low',
    })),
    interpretation:
      'Production formula `expectedDeposit = cashSales + signed entry-adjustments` is the canonical CAO cash rule (matches dss-workflow.ts:2838). ' +
      `Empirical noise floor σ = $${stdev(allResid).toFixed(0)} chain-wide. Per-location σ ranges from $${perLoc[0]?.residSigma.toFixed(0) ?? '?'} (${perLoc[0]?.location ?? '?'}) to $${perLoc[perLoc.length-1]?.residSigma.toFixed(0) ?? '?'} (${perLoc[perLoc.length-1]?.location ?? '?'}). ` +
      'Signal threshold = 2σ per location. Single-day cash variance below threshold is consistent with that store\'s natural noise; above it warrants investigation.',
  };

  const db = await getDb();
  await db.collection('cash_rule').deleteMany({});
  await db.collection('cash_rule').insertOne(out as any);
  console.log(`\n✓ Persisted production-formula noise floors to Mongo cash_rule collection`);

  process.exit(0);
})().catch(e => { console.error(e?.stack || e?.message); process.exit(1); });
