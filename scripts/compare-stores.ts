// Compare R365 vs Toast for multiple (date, location) pairs in one go.
// Outputs a side-by-side table per location showing where the numbers
// reconcile and where they don't — independent of approval status.
//
// Usage: tsx scripts/compare-stores.ts <date> [loc1,loc2,...]

import 'dotenv/config';
import { chromium, type Page } from 'playwright';
import { r365Login, getDSSFormUrls } from '../src/reconciliation/dss-workflow.js';
import {
  fetchOrders,
  fetchCashEntries,
  RESTAURANTS,
  type ToastOrder,
  type ToastCashEntry,
} from '../src/toast/client.js';
import { isoToBusinessDate } from '../src/toast/ingest.js';

interface Comparison {
  location:           string;
  approved:           boolean | null;
  toastNet:           number | null;
  toastTax:           number | null;
  toastPayments:      number | null;   // sum of payment.amount
  toastCoherence:     number | null;   // payments − (net + tax). 0 = self-balanced
  r365Net:            number | null;
  netDelta:           number | null;
  toastCashAtTill:    number | null;
  r365CashCounted:    number | null;
  cashCountDelta:     number | null;
  r365Deposit:        number | null;
  r365OverShort:      number | null;
  toastOrderCount:    number | null;
  r365CashTxnCount:   number | null;
  r365CreditTxnCount: number | null;
  error?:             string;
}

function aggregateToast(orders: ToastOrder[], cashEntries: ToastCashEntry[]): {
  net: number; tax: number; tip: number; serviceCharge: number;
  totalAmount: number;          // sum(check.totalAmount) excluding voided checks
  cash: number; payments: number; tips: number;
  refunded: number;
  voidedCheckAmount: number; voidedCheckCount: number;
  voidedPaymentCount: number; refundedPaymentCount: number;
  entryAdj: number; orderCount: number;
} {
  let net = 0, tax = 0, tip = 0, serviceCharge = 0, totalAmount = 0;
  let cash = 0, payments = 0, tips = 0;
  let refunded = 0, voidedCheckAmount = 0;
  let voidedCheckCount = 0, voidedPaymentCount = 0, refundedPaymentCount = 0;
  let entryAdj = 0;

  for (const order of orders as any[]) {
    if (order.voided) continue;
    for (const check of (order.checks ?? [])) {
      if (check.voided || check.deleted) {
        voidedCheckCount++;
        voidedCheckAmount += Number(check.amount ?? 0);
        continue;
      }
      net         += Number(check.amount      ?? 0);
      tax         += Number(check.taxAmount   ?? 0);
      tip         += Number(check.tipAmount   ?? 0);
      totalAmount += Number(check.totalAmount ?? 0);
      for (const sc of (check.appliedServiceCharges ?? [])) {
        serviceCharge += Number((sc as any).chargeAmount ?? 0);
      }
      for (const payment of (check.payments ?? [])) {
        if (payment.voidInfo) { voidedPaymentCount++; continue; }
        const amt        = Number(payment.amount       ?? 0);
        const tipAmt     = Number(payment.tipAmount    ?? 0);
        const refundAmt  = Number(payment.refundAmount ?? 0);
        if (String(payment.refundStatus ?? 'NONE').toUpperCase() !== 'NONE' && refundAmt > 0) refundedPaymentCount++;

        const netCollected = amt - refundAmt;
        payments += netCollected;
        tips     += tipAmt;
        refunded += refundAmt;
        if (String(payment.type ?? '').toUpperCase() === 'CASH') cash += netCollected;
      }
    }
  }
  for (const e of cashEntries as any[]) entryAdj += Number(e.amount ?? 0);

  return {
    net: round(net), tax: round(tax), tip: round(tip), serviceCharge: round(serviceCharge),
    totalAmount: round(totalAmount),
    cash: round(cash), payments: round(payments), tips: round(tips),
    refunded: round(refunded), voidedCheckAmount: round(voidedCheckAmount),
    voidedCheckCount, voidedPaymentCount, refundedPaymentCount,
    entryAdj: round(entryAdj), orderCount: orders.length,
  };
}

function round(n: number): number { return Math.round(n * 100) / 100; }

async function readR365Form(page: Page, formUrl: string): Promise<{
  approved: boolean | null;
  netSales: number | null;
  totalDeposit: number | null;
  overShort: number | null;
  cashCounted: number | null;
  cashTxnCount: number | null;
  creditTxnCount: number | null;
}> {
  await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
  await page.waitForTimeout(2_000);
  const frame = page.frames().find(f => /DailySalesSummary/i.test(f.url()));
  if (!frame) return { approved: null, netSales: null, totalDeposit: null, overShort: null, cashCounted: null, cashTxnCount: null, creditTxnCount: null };

  const formId = formUrl.split('/').pop()!;
  const body = await frame.evaluate(async (id) => {
    const r = await fetch(`/ServiceStack/DailySalesSummaries/${id}`, {
      credentials: 'include',
      headers:     { Accept: 'application/json' },
    });
    if (!r.ok) return null;
    return await r.json();
  }, formId).catch(() => null);

  const m = (body as any)?.model ?? {};
  return {
    approved:        m.dm_ApprovalStatus === 2 || m.approvalStatus === 2 ? true : (m.dm_ApprovalStatus === 1 ? false : null),
    netSales:        m.dm_NetSales != null ? round(Number(m.dm_NetSales)) : null,
    totalDeposit:    m.dm_TotalDeposit != null ? round(Number(m.dm_TotalDeposit)) : null,
    overShort:       m.dm_OverShort != null ? round(Number(m.dm_OverShort)) : null,
    cashCounted:     m.dm_POSCashCoinCheckTotal != null ? round(Number(m.dm_POSCashCoinCheckTotal)) : null,
    cashTxnCount:    m.dm_CashPaymentCount != null ? Number(m.dm_CashPaymentCount) : null,
    creditTxnCount:  m.dm_CreditCardPaymentCount != null ? Number(m.dm_CreditCardPaymentCount) : null,
  };
}

async function main(): Promise<void> {
  const date     = process.argv[2];
  const locArg   = process.argv[3];
  if (!date) { console.error('usage: tsx scripts/compare-stores.ts <date> [loc1,loc2,...]'); process.exit(2); }

  const locations = locArg
    ? locArg.split(',').map(s => s.trim())
    : ['Quail Roost', 'Galloway', 'Pinecrest', 'Coral Way', 'Sunset', 'Hallandale', 'Tampa', 'Islamorada'];

  console.log(`[compare] date=${date}  locations=${locations.length}\n`);

  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
  });
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await ctx.newPage();

  try {
    await r365Login(page);
    console.log('[compare] logged in');

    const formUrls = await getDSSFormUrls(page, date);
    console.log(`[compare] R365 grid: ${formUrls.size} form URLs found\n`);

    const results: Comparison[] = [];
    const businessDate = String(isoToBusinessDate(date));

    for (const location of locations) {
      const guid    = RESTAURANTS[location];
      const formUrl = formUrls.get(location);
      const r: Comparison = {
        location,
        approved:           null,
        toastNet:           null,
        toastTax:           null,
        toastPayments:      null,
        toastCoherence:     null,
        r365Net:            null,
        netDelta:           null,
        toastCashAtTill:    null,
        r365CashCounted:    null,
        cashCountDelta:     null,
        r365Deposit:        null,
        r365OverShort:      null,
        toastOrderCount:    null,
        r365CashTxnCount:   null,
        r365CreditTxnCount: null,
      };

      if (!guid)    { r.error = 'no Toast GUID';            results.push(r); continue; }
      if (!formUrl) { r.error = 'no R365 form (closed?)';   results.push(r); continue; }

      try {
        const [orders, cashEntries] = await Promise.all([
          fetchOrders(guid, businessDate),
          fetchCashEntries(guid, businessDate),
        ]);
        const t = aggregateToast(orders, cashEntries);
        r.toastNet         = t.net;
        r.toastTax         = t.tax;
        r.toastPayments    = t.payments;
        // Closed-loop identity using totalAmount (which Toast already
        // computes as items + tax + tip + service charge):
        //   sum(check.totalAmount) === sum(payment.amount + payment.tipAmount)
        // Both are net of voided checks/payments and refunds.
        const billedTotal    = round(t.totalAmount);
        const collectedTotal = round(t.payments + t.tips);
        r.toastCoherence   = round(collectedTotal - billedTotal);
        r.toastCashAtTill  = t.cash;
        r.toastOrderCount  = t.orderCount;
        // Stash the breakdown components on the row for diagnostic output
        (r as any).billedTotal = billedTotal;
        (r as any).collectedTotal = collectedTotal;
        (r as any).serviceCharge = t.serviceCharge;
        (r as any).tip = t.tip;
        (r as any).tips_paymentSide = t.tips;
        (r as any).refunded = t.refunded;
        (r as any).voidedCheckCount = t.voidedCheckCount;
        (r as any).voidedCheckAmount = t.voidedCheckAmount;
        (r as any).voidedPaymentCount = t.voidedPaymentCount;
        (r as any).refundedPaymentCount = t.refundedPaymentCount;

        const r365 = await readR365Form(page, formUrl);
        r.approved           = r365.approved;
        r.r365Net            = r365.netSales;
        r.r365Deposit        = r365.totalDeposit;
        r.r365OverShort      = r365.overShort;
        r.r365CashCounted    = r365.cashCounted;
        r.r365CashTxnCount   = r365.cashTxnCount;
        r.r365CreditTxnCount = r365.creditTxnCount;

        if (r.toastNet !== null && r.r365Net !== null) {
          r.netDelta = round(r.toastNet - r.r365Net);
        }
        if (r.toastCashAtTill !== null && r.r365CashCounted !== null) {
          r.cashCountDelta = round(r.toastCashAtTill - r.r365CashCounted);
        }
      } catch (err: any) {
        r.error = err?.message ?? String(err);
      }

      results.push(r);
      console.log(`  ${location}: done (orders=${r.toastOrderCount}, netΔ=${r.netDelta != null ? '$' + r.netDelta.toFixed(2) : 'n/a'})`);
    }

    // ── Render side-by-side table ────────────────────────────────────────
    console.log(`\n${'='.repeat(120)}`);
    console.log(`COMPARISON · ${date}`);
    console.log('='.repeat(120));
    console.log(
      'Location'.padEnd(18) +
      'Appr'.padEnd(6) +
      'Net'.padStart(9) +
      'Tax'.padStart(8) +
      'Tip'.padStart(8) +
      'Svc'.padStart(8) +
      'Billed'.padStart(10) +
      'Collected'.padStart(11) +
      'CoherΔ'.padStart(10) +
      'Voids'.padStart(7) +
      'OvShort'.padStart(10),
    );
    console.log('-'.repeat(115));
    for (const r of results) {
      const fmt = (n: number | null, w = 9) => (n === null ? 'n/a' : `$${n.toFixed(2)}`).padStart(w);
      const tip = (r as any).tip ?? null;
      const svc = (r as any).serviceCharge ?? null;
      const billed = (r as any).billedTotal ?? null;
      const collected = (r as any).collectedTotal ?? null;
      const voidedCheckCount = (r as any).voidedCheckCount ?? 0;
      const voidedPaymentCount = (r as any).voidedPaymentCount ?? 0;
      const totalVoids = voidedCheckCount + voidedPaymentCount;
      const appr = r.approved === true ? '✓' : r.approved === false ? '✗' : '?';
      const cohMark = r.toastCoherence === 0 ? '✓' : (r.toastCoherence != null ? '✗' : '?');
      console.log(
        r.location.padEnd(18) +
        appr.padEnd(6) +
        fmt(r.toastNet, 9) +
        fmt(r.toastTax, 8) +
        fmt(tip, 8) +
        fmt(svc, 8) +
        fmt(billed, 10) +
        fmt(collected, 11) +
        ` ${cohMark}` + fmt(r.toastCoherence, 8) +
        String(totalVoids).padStart(7) +
        fmt(r.r365OverShort, 10),
      );
      if (r.error) console.log(`     ↳ ${r.error}`);
    }
    console.log('='.repeat(120));
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch(e => { console.error('FATAL:', e.message ?? e); process.exit(1); });
