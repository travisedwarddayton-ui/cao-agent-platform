// Diagnose the DQ-02 cash-equation failure.
//
// Hypothesis: the equation `overShort = totalDeposit − (netSales − paidoutTotal)`
// uses TOTAL netSales when it should use CASH-only netSales. Credit card sales
// deposit to a merchant account separately, so they don't belong in a cash
// reconciliation. If that's the missing variable, the offset on each row
// should ≈ the credit-card-sales portion for that day.

import 'dotenv/config';
import { query } from '../src/graph/driver.js';
import { getR365RowsInRange } from '../src/r365/store.js';

const isoToBd = (iso: string) => Number(iso.replaceAll('-', ''));
const fmtUSD = (n: number) =>
  (n < 0 ? '-$' : ' $') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

(async () => {
  // ── Step 1: identify the schema of ToastOrder so we know what tender breakdown we have
  const sch = await query<{ k: string[] }>(`
    MATCH (o:ToastOrder)
    WHERE o.businessDate >= 20260501
    WITH o LIMIT 1
    RETURN keys(o) AS k
  `);
  console.log('\n📋 ToastOrder schema (sample row):');
  console.log('   ' + (sch[0]?.k || []).sort().join(', '));

  // ── Step 2: pull a sample of imbalanced rows from R365
  const dateFrom = '2026-04-15', dateTo = '2026-05-09';
  const rows = await getR365RowsInRange(dateFrom, dateTo);
  console.log(`\n📊 ${rows.length} R365 rows in window ${dateFrom}..${dateTo}`);
  console.log(`    Approved:                       ${rows.filter(r => r.status === 'Approved').length}`);
  console.log(`    With paidoutTotal filled:       ${rows.filter(r => r.paidoutTotal != null).length}`);
  console.log(`    With totalDeposit > 0:          ${rows.filter(r => (r.totalDeposit ?? 0) > 0).length}`);
  console.log(`    All three:                      ${rows.filter(r => r.status === 'Approved' && r.paidoutTotal != null && (r.totalDeposit ?? 0) > 0).length}`);

  // Loosen filter — diagnose the broadest case first; we'll subdivide below.
  // Sort by date so we look at recent activity, where managers are most likely
  // to still be filling rows correctly.
  const candidates = rows
    .filter(r => r.status === 'Approved' && (r.totalDeposit ?? 0) > 0)
    .sort((a, b) => b.date.localeCompare(a.date));

  console.log(`\n   Diagnosing ${Math.min(20, candidates.length)} of ${candidates.length} Approved+deposited rows (paidout may be null)`);

  // ── Step 3: for each candidate, fetch Toast tender breakdown and compute every plausible equation
  console.log('\n══════════════════════════════════════════════════════════════════════════════════════');
  console.log('  Per-row diagnosis');
  console.log('══════════════════════════════════════════════════════════════════════════════════════');
  const offsets: number[] = [];
  const credits: number[] = [];
  const offsetMinusCredit: number[] = [];
  const offsetMinusTax: number[] = [];

  for (const r of candidates.slice(0, 20)) {
    const expected = r.netSales - (r.paidoutTotal ?? 0);
    const computedOS = (r.totalDeposit ?? 0) - expected;
    const recordedOS = r.overShort ?? 0;
    const offset = computedOS - recordedOS;

    // Toast tender breakdown for that day. ToastOrder schema:
    //   netRevenue   — pre-tax pre-tip net sales (matches R365 netSales concept)
    //   totalAmount  — what customer paid (post-tax/tip)
    //   taxAmount    — tax collected
    //   tipAmount    — tip
    //   paymentTypes — array of tender labels (CASH, CREDIT, GIFT_CARD, OTHER)
    //                  one entry per Payment record on the order
    const t = await query<{
      orderCount: any; totalNetRev: any; totalAmount: any; totalTax: any; totalTip: any;
      cashOrders: any; creditOrders: any; mixedOrders: any;
    }>(`
      MATCH (o:ToastOrder)
      WHERE o.businessDate = $bd AND o.locationName = $loc AND coalesce(o.voided, false) = false
      RETURN count(o)                                 AS orderCount,
             sum(coalesce(o.netRevenue, 0))           AS totalNetRev,
             sum(coalesce(o.totalAmount, 0))          AS totalAmount,
             sum(coalesce(o.taxAmount, 0))            AS totalTax,
             sum(coalesce(o.tipAmount, 0))            AS totalTip,
             count(CASE WHEN size(o.paymentTypes) = 1 AND o.paymentTypes[0] = 'CASH' THEN 1 END) AS cashOrders,
             count(CASE WHEN size(o.paymentTypes) = 1 AND o.paymentTypes[0] <> 'CASH' AND o.paymentTypes[0] IS NOT NULL THEN 1 END) AS creditOrders,
             count(CASE WHEN size(o.paymentTypes) > 1 OR o.paymentTypes IS NULL THEN 1 END)      AS mixedOrders
    `, { bd: isoToBd(r.date), loc: r.location });
    const toastRev      = Number(t[0]?.totalNetRev?.toNumber?.()  ?? t[0]?.totalNetRev  ?? 0);
    const toastAmount   = Number(t[0]?.totalAmount?.toNumber?.()  ?? t[0]?.totalAmount  ?? 0);
    const toastTax      = Number(t[0]?.totalTax?.toNumber?.()     ?? t[0]?.totalTax     ?? 0);
    const toastTip      = Number(t[0]?.totalTip?.toNumber?.()     ?? t[0]?.totalTip     ?? 0);
    const cashOrderN    = Number(t[0]?.cashOrders?.toNumber?.()   ?? t[0]?.cashOrders   ?? 0);
    const creditOrderN  = Number(t[0]?.creditOrders?.toNumber?.() ?? t[0]?.creditOrders ?? 0);
    const mixedOrderN   = Number(t[0]?.mixedOrders?.toNumber?.()  ?? t[0]?.mixedOrders  ?? 0);

    // The Toast revenue field is typically pre-tax pre-tip (a.k.a. net sales).
    // The Toast totalAmount field is what the customer paid (post-tax/tip).
    // The credit-vs-cash split lives on the Payment subdocument, which we'd
    // need to re-ingest if not already present. For now we infer:
    //   plausible_credit_sales ≈ toastAmount − toastCash   (if cash was tracked)
    //   if no cash field, we just see how close the offset matches typical mixes.

    offsets.push(offset);
    offsetMinusTax.push(offset - toastTax);

    const totalOrderN = cashOrderN + creditOrderN + mixedOrderN;
    const cashPct     = totalOrderN > 0 ? cashOrderN / totalOrderN : 0;
    const creditPct   = totalOrderN > 0 ? creditOrderN / totalOrderN : 0;

    console.log(`\n  ${r.location.padEnd(16)} ${r.date}`);
    console.log(`    R365: netSales=${fmtUSD(r.netSales)}  paidout=${r.paidoutTotal != null ? fmtUSD(r.paidoutTotal) : '(null)'}  totalDeposit=${fmtUSD(r.totalDeposit!)}  recordedOS=${fmtUSD(recordedOS)}`);
    console.log(`    Computed (using R365 netSales): expected_cash=${fmtUSD(expected)}  computed_OS=${fmtUSD(computedOS)}  OFFSET=${fmtUSD(offset)}`);
    console.log(`    Toast:    netRev=${fmtUSD(toastRev)}  totalPaid=${fmtUSD(toastAmount)}  tax=${fmtUSD(toastTax)}  tip=${fmtUSD(toastTip)}`);
    console.log(`    Tender:   ${cashOrderN} pure-cash · ${creditOrderN} pure-credit · ${mixedOrderN} mixed/unknown   (cash-orders ratio = ${(cashPct*100).toFixed(0)}%)`);
    console.log(`    Hypothesis tests:`);
    console.log(`      offset − tax           = ${fmtUSD(offset - toastTax)}  ← if ≈ 0, tax is the missing variable`);
    console.log(`      offset − tip           = ${fmtUSD(offset - toastTip)}`);
    console.log(`      offset − (tax + tip)   = ${fmtUSD(offset - toastTax - toastTip)}`);
    console.log(`      ratio offset/netSales  = ${(offset / r.netSales * 100).toFixed(1)}%`);
    console.log(`      cash-orders ratio (Toast) = ${(cashPct*100).toFixed(0)}%   (if ratio offset/netSales ≈ 1 - cashPct, credit is the missing variable)`);
  }

  // ── Step 4: aggregate diagnostic
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(xs.length, 1);
  const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)] ?? 0;
  };

  console.log('\n══════════════════════════════════════════════════════════════════════════════════════');
  console.log('  Summary across the ' + Math.min(20, candidates.length) + ' rows above');
  console.log('══════════════════════════════════════════════════════════════════════════════════════');
  console.log(`  mean offset:                ${fmtUSD(mean(offsets))}`);
  console.log(`  median offset:              ${fmtUSD(median(offsets))}`);
  console.log(`  mean (offset − tax):        ${fmtUSD(mean(offsetMinusTax))}   ← if ≈ 0, tax is the missing variable`);

  // ── Step 5: Look at one specific row exhaustively to understand the data shape
  if (candidates.length > 0) {
    const r = candidates[0];
    const tenders = await query(`
      MATCH (o:ToastOrder)
      WHERE o.businessDate = $bd AND o.location = $loc AND NOT o.voided
      RETURN o.guid AS guid, o.revenue AS revenue, o.totalAmount AS totalAmount,
             o.taxAmount AS tax, o.tipAmount AS tip
      LIMIT 3
    `, { bd: isoToBd(r.date), loc: r.location });
    console.log(`\n  Sample raw orders for ${r.location} ${r.date}:`);
    console.log('  ', JSON.stringify(tenders, null, 2));
  }

  process.exit(0);
})().catch(e => {
  console.error(e?.stack || e?.message || e);
  process.exit(1);
});
