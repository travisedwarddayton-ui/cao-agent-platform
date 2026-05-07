// Dump the Toast POS data for one (date, location) pair, broken out by
// the categories that matter for reconciliation: items, taxes, payments
// by type, comps/discounts, refunds, service charges, gift cards.
//
// Usage: tsx scripts/dump-toast-day.ts <date> <location>

import 'dotenv/config';
import { fetchOrders, fetchCashEntries, RESTAURANTS } from '../src/toast/client.js';
import { isoToBusinessDate } from '../src/toast/ingest.js';

async function main(): Promise<void> {
  const date     = process.argv[2];
  const location = process.argv[3];
  if (!date || !location) {
    console.error('usage: tsx scripts/dump-toast-day.ts <date> <location>');
    process.exit(2);
  }

  const guid = RESTAURANTS[location];
  if (!guid) {
    console.error(`Unknown location: ${location}. Known: ${Object.keys(RESTAURANTS).join(', ')}`);
    process.exit(2);
  }

  const businessDate = String(isoToBusinessDate(date));
  console.log(`[dump-toast] location=${location} guid=${guid} businessDate=${businessDate}\n`);

  const [orders, cashEntries] = await Promise.all([
    fetchOrders(guid, businessDate),
    fetchCashEntries(guid, businessDate),
  ]);

  console.log(`Orders: ${orders.length}`);
  console.log(`Cash entries: ${cashEntries.length}\n`);

  // Aggregate
  let checkAmountSum     = 0;
  let taxSum             = 0;
  let tipSum             = 0;
  let serviceChargeSum   = 0;
  let discountSum        = 0;
  const paymentsByType: Record<string, { count: number; total: number; tipTotal: number }> = {};
  let refundCount        = 0;
  let refundAmount       = 0;
  let voidedCount        = 0;
  let giftCardSold       = 0;
  let giftCardRedeemed   = 0;
  const itemsByCategory: Record<string, { qty: number; total: number }> = {};
  const allCheckKeys     = new Set<string>();
  const allPaymentKeys   = new Set<string>();
  let firstCheck: any = null;
  let firstPayment: any = null;

  for (const order of orders as any[]) {
    if (order.voided)        voidedCount++;
    for (const check of (order.checks ?? [])) {
      Object.keys(check).forEach(k => allCheckKeys.add(k));
      if (!firstCheck) firstCheck = check;
      checkAmountSum   += Number(check.amount ?? 0);
      taxSum           += Number(check.taxAmount ?? 0);
      tipSum           += Number(check.tipAmount ?? 0);
      serviceChargeSum += Number(check.totalAmount ?? 0) - Number(check.amount ?? 0) - Number(check.taxAmount ?? 0) - Number(check.tipAmount ?? 0);

      for (const sel of (check.selections ?? [])) {
        const cat = String((sel as any).salesCategory?.name ?? (sel as any).itemGroup?.name ?? 'uncategorized');
        itemsByCategory[cat] ??= { qty: 0, total: 0 };
        itemsByCategory[cat].qty   += Number((sel as any).quantity ?? 0);
        itemsByCategory[cat].total += Number((sel as any).price ?? 0);

        if ((sel as any).voided) voidedCount++;
        if ((sel as any).refundDetails) { refundCount++; refundAmount += Number((sel as any).refundDetails.refundAmount ?? 0); }
        for (const d of ((sel as any).appliedDiscounts ?? [])) {
          discountSum += Number(d.discountAmount ?? 0);
        }
      }

      for (const payment of (check.payments ?? [])) {
        Object.keys(payment).forEach(k => allPaymentKeys.add(k));
        if (!firstPayment) firstPayment = payment;
        const type = String(payment.type ?? 'UNKNOWN').toUpperCase();
        const amt  = Number(payment.amount ?? 0);
        const tip  = Number(payment.tipAmount ?? 0);
        paymentsByType[type] ??= { count: 0, total: 0, tipTotal: 0 };
        paymentsByType[type].count++;
        paymentsByType[type].total    += amt;
        paymentsByType[type].tipTotal += tip;

        if (payment.refundStatus && payment.refundStatus !== 'NONE') {
          refundCount++;
          refundAmount += Number(payment.refundAmount ?? 0);
        }
      }
    }
  }

  console.log('=== AGGREGATES ===');
  console.log(`  check.amount sum (the "net" the gate uses) : $${checkAmountSum.toFixed(2)}`);
  console.log(`  check.taxAmount sum                        : $${taxSum.toFixed(2)}`);
  console.log(`  check.tipAmount sum                        : $${tipSum.toFixed(2)}`);
  console.log(`  service charges (totalAmount − net − tax − tip): $${serviceChargeSum.toFixed(2)}`);
  console.log(`  applied discounts (sum)                    : $${discountSum.toFixed(2)}`);
  console.log(`  refund count / amount                      : ${refundCount} / $${refundAmount.toFixed(2)}`);
  console.log(`  voided count                               : ${voidedCount}`);

  console.log('\n=== PAYMENTS BY TYPE ===');
  for (const [type, agg] of Object.entries(paymentsByType).sort(([a], [b]) => a.localeCompare(b))) {
    console.log(`  ${type.padEnd(20)} count=${String(agg.count).padStart(4)}  total=$${agg.total.toFixed(2).padStart(10)}  tips=$${agg.tipTotal.toFixed(2).padStart(8)}`);
  }

  console.log('\n=== ITEMS BY CATEGORY ===');
  for (const [cat, agg] of Object.entries(itemsByCategory).sort((a, b) => b[1].total - a[1].total)) {
    console.log(`  ${cat.padEnd(40)} qty=${String(agg.qty).padStart(4)}  total=$${agg.total.toFixed(2).padStart(10)}`);
  }

  console.log('\n=== CASH ENTRIES (drawer adjustments) ===');
  if (cashEntries.length === 0) {
    console.log('  (none)');
  } else {
    for (const e of cashEntries as any[]) {
      console.log(`  ${(e.date || '').padEnd(20)} amount=$${Number(e.amount ?? 0).toFixed(2)}  type=${e.type ?? '?'}  notes=${e.notes ?? ''}`);
    }
  }

  console.log('\n=== SCHEMA — first check keys (so we know what fields exist) ===');
  console.log('  ' + [...allCheckKeys].sort().join(', '));
  console.log('\n=== SCHEMA — first payment keys ===');
  console.log('  ' + [...allPaymentKeys].sort().join(', '));

  if (firstCheck) {
    console.log('\n=== FIRST CHECK SAMPLE (numeric fields only) ===');
    for (const [k, v] of Object.entries(firstCheck).filter(([_, v]) => typeof v === 'number')) {
      console.log(`  ${k}: $${(v as number).toFixed(2)}`);
    }
  }
  if (firstPayment) {
    console.log('\n=== FIRST PAYMENT SAMPLE ===');
    for (const [k, v] of Object.entries(firstPayment).filter(([_, v]) => v !== null && typeof v !== 'object')) {
      console.log(`  ${k}: ${v}`);
    }
  }
}

main().catch(e => { console.error('FATAL:', e.message ?? e); process.exit(1); });
