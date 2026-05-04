// Run the accounting gate for a single (date, location) pair and print
// the full diagnostics. No vision agent, no clicks — just the gate.
//
// Usage:
//   tsx scripts/check-gate.ts <date> <location>
//   tsx scripts/check-gate.ts 2026-04-29 Islamorada

import 'dotenv/config';
import { chromium } from 'playwright';
import { r365Login } from '../src/reconciliation/dss-workflow.js';
import { isApprovable } from '../src/reconciliation/approval-gates.js';

async function main(): Promise<void> {
  const date     = process.argv[2];
  const location = process.argv[3];
  if (!date || !location) {
    console.error('usage: tsx scripts/check-gate.ts <date> <location>');
    process.exit(2);
  }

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
    console.log(`[check-gate] logged in; checking ${location} on ${date}\n`);

    const result = await isApprovable({ page, date, location });

    console.log(`=== RESULT ===`);
    console.log(`approvable : ${result.ok ? 'YES' : 'NO'}`);
    console.log(`reasonCode : ${result.reasonCode}`);
    if (result.reason) console.log(`reason     : ${result.reason}`);
    console.log();
    console.log(`=== DIAGNOSTICS ===`);
    const d = result.diagnostics;
    console.log(`R365`);
    console.log(`  approvalStatus       : ${d.r365ApprovalStatus}`);
    console.log(`  netSales             : ${d.r365NetSales !== null ? '$' + d.r365NetSales.toFixed(2) : 'null'}`);
    console.log(`  deposit              : ${d.r365Deposit !== null ? '$' + d.r365Deposit.toFixed(2) : 'null'}`);
    console.log(`  transactionId        : ${d.r365TransactionId ?? 'null'}`);
    console.log(`  validationMessage    : ${d.r365ValidationMessage ?? '(none)'}`);
    console.log(`  journal D            : ${d.journalDebit !== null ? '$' + d.journalDebit.toFixed(2) : 'null'}`);
    console.log(`  journal C            : ${d.journalCredit !== null ? '$' + d.journalCredit.toFixed(2) : 'null'}`);
    console.log(`  journal variance     : ${d.journalVariance !== null ? '$' + d.journalVariance.toFixed(2) : 'null'}`);
    console.log(`Toast`);
    console.log(`  netSales             : ${d.toastNetSales !== null ? '$' + d.toastNetSales.toFixed(2) : 'null'}`);
    console.log(`  fullDayCashPayments  : ${d.toastFullDayCashPay !== null ? '$' + d.toastFullDayCashPay.toFixed(2) : 'null'}`);
    console.log(`  nonCashPayments      : ${d.toastNonCashPayments !== null ? '$' + d.toastNonCashPayments.toFixed(2) : 'null'}`);
    console.log(`  totalTax             : ${d.toastTax !== null ? '$' + d.toastTax.toFixed(2) : 'null'}`);
    console.log(`  cashEntryAdjustments : ${d.toastEntryAdjustments !== null ? '$' + d.toastEntryAdjustments.toFixed(2) : 'null'}`);
    console.log(`Derived`);
    console.log(`  nonCashNet (pre-tax) : ${d.nonCashNet !== null ? '$' + d.nonCashNet.toFixed(2) : 'null'}`);
    console.log(`  fullDayDeposit       : ${d.fullDayDeposit !== null ? '$' + d.fullDayDeposit.toFixed(2) : 'null'}`);
    console.log(`  netVariance R-T      : ${d.netVarianceR365vsToast !== null ? '$' + d.netVarianceR365vsToast.toFixed(2) : 'null'}`);
    console.log(`  coherenceVariance    : ${d.coherenceVariance !== null ? '$' + d.coherenceVariance.toFixed(2) : 'null'}`);
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch(e => { console.error('FATAL:', e.message ?? e); process.exit(1); });
