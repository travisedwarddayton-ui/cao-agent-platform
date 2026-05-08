// Focused proof for the deposit-write mechanism alone.
//
// Target: an Unapproved DSS row with Deposit1 = $0 (the bug shape the
// bookkeeper reported). Computes the Toast cash deposit (cash payments +
// drawer entries), calls writeDepositInPlace, and reports R365 before/
// after. NO approval click — this proves the missing mechanism in
// isolation. The integrated pipeline (gate → write → approve) wires
// the same writeDepositInPlace into approve-via-vision.ts.
//
// Usage: tsx scripts/proof-deposit-write.ts <date> <location>

import 'dotenv/config';
import { chromium } from 'playwright';
import {
  r365Login,
  getDSSFormUrls,
  writeDepositInPlace,
} from '../src/reconciliation/dss-workflow.js';
import {
  fetchOrders,
  fetchCashEntries,
  RESTAURANTS,
} from '../src/toast/client.js';
import { isoToBusinessDate } from '../src/toast/ingest.js';

const date     = process.argv[2];
const location = process.argv[3];
if (!date || !location) {
  console.error('usage: tsx scripts/proof-deposit-write.ts <date> <location>');
  process.exit(2);
}

const r = (n: number) => Math.round(n * 100) / 100;

(async () => {
  const guid = RESTAURANTS[location];
  if (!guid) { console.error(`unknown location: ${location}`); process.exit(2); }

  // ── 1) Compute expected cash deposit from Toast ──────────────────────
  console.log(`[proof] target: ${location}  ${date}\n`);
  const businessDate = String(isoToBusinessDate(date));
  console.log(`[proof] computing Toast cash deposit (businessDate=${businessDate})...`);
  const [orders, cashEntries] = await Promise.all([
    fetchOrders(guid, businessDate),
    fetchCashEntries(guid, businessDate),
  ]);

  let cashPayments  = 0;
  let drawerEntries = 0;
  for (const o of orders as any[]) {
    if (o.voided) continue;
    for (const c of (o.checks ?? [])) {
      if (c.voided || c.deleted) continue;
      for (const p of (c.payments ?? [])) {
        if (p.voidInfo) continue;
        if (String(p.type ?? '').toUpperCase() !== 'CASH') continue;
        cashPayments += (Number(p.amount ?? 0) - Number(p.refundAmount ?? 0));
      }
    }
  }
  for (const e of cashEntries as any[]) drawerEntries += Number(e.amount ?? 0);

  const expectedDeposit = r(cashPayments + drawerEntries);
  console.log(`[proof] Toast cash payments:   $${r(cashPayments).toFixed(2)}`);
  console.log(`[proof] Toast drawer entries:  $${r(drawerEntries).toFixed(2)}`);
  console.log(`[proof] Expected Deposit1:     $${expectedDeposit.toFixed(2)}\n`);

  // ── 2) Open R365, find form URL, capture state BEFORE ────────────────
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
  });
  const ctx = await browser.newContext({
    viewport:  { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await ctx.newPage();

  try {
    await r365Login(page);
    const formUrls = await getDSSFormUrls(page, date);
    const formUrl  = formUrls.get(location);
    if (!formUrl) {
      console.error(`No R365 row found for ${location} on ${date}`);
      process.exit(1);
    }
    console.log(`[proof] form URL: ${formUrl}\n`);

    const formId = formUrl.split('/').pop()!;
    const captureState = async (): Promise<any> => {
      await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
      await page.waitForTimeout(2_500);
      const frame = page.frames().find(f => /DailySalesSummary/i.test(f.url()));
      if (!frame) throw new Error('iframe did not load');
      const body = await frame.evaluate(async (id) => {
        const r = await fetch(`/ServiceStack/DailySalesSummaries/${id}`, {
          credentials: 'include',
          headers:     { Accept: 'application/json' },
        });
        if (!r.ok) return { __error: `HTTP ${r.status}` };
        return await r.json();
      }, formId);
      return (body as any).model || {};
    };

    console.log('═'.repeat(70));
    console.log('BEFORE — R365 form state');
    console.log('═'.repeat(70));
    const before = await captureState();
    console.log(`  Deposit1:           $${Number(before.Deposit1 || 0).toFixed(2)}`);
    console.log(`  dm_TotalDeposit:    $${Number(before.dm_TotalDeposit || 0).toFixed(2)}`);
    console.log(`  dm_OverShort:       $${Number(before.dm_OverShort || 0).toFixed(2)}`);
    console.log(`  dm_NetSales:        $${Number(before.dm_NetSales || 0).toFixed(2)}`);
    console.log(`  dm_ApprovalStatus:  ${before.dm_ApprovalStatus}  (1=Unapproved, 2=Approved)`);

    // ── 3) Apply the fix: write Deposit1 ─────────────────────────────────
    console.log('\n' + '═'.repeat(70));
    console.log(`STEP — write Deposit1 = $${expectedDeposit.toFixed(2)}`);
    console.log('═'.repeat(70));
    const writeResult = await writeDepositInPlace(page, formUrl, expectedDeposit);
    console.log(`  ok:                 ${writeResult.ok}`);
    console.log(`  noop:               ${writeResult.noop}`);
    console.log(`  reason:             ${writeResult.reason}`);
    console.log(`  echoed Deposit1:    $${(writeResult.echoedDeposit ?? 0).toFixed(2)}`);
    console.log(`  echoed Total:       $${(writeResult.echoedTotalDeposit ?? 0).toFixed(2)}`);
    console.log(`  echoed OverShort:   $${(writeResult.echoedOverShort ?? 0).toFixed(2)}`);
    if (writeResult.journalBalanced != null) {
      console.log(`  journal:            ${writeResult.journalBalanced ? '✓ balanced' : `⚠ off $${writeResult.journalDelta}`}, deposit line ${writeResult.depositLineFound ? '✓ found' : '✗ missing'}`);
    }

    if (!writeResult.ok) {
      console.error(`\n✗ Deposit write failed: ${writeResult.reason}`);
      process.exit(1);
    }

    // ── 4) Independent re-capture: AFTER ─────────────────────────────────
    console.log('\n' + '═'.repeat(70));
    console.log('AFTER — R365 form state (independent re-fetch)');
    console.log('═'.repeat(70));
    const after = await captureState();
    console.log(`  Deposit1:           $${Number(after.Deposit1 || 0).toFixed(2)}`);
    console.log(`  dm_TotalDeposit:    $${Number(after.dm_TotalDeposit || 0).toFixed(2)}`);
    console.log(`  dm_OverShort:       $${Number(after.dm_OverShort || 0).toFixed(2)}`);
    console.log(`  dm_ApprovalStatus:  ${after.dm_ApprovalStatus}  (still Unapproved — we did NOT click approve)`);

    // ── 5) Side-by-side diff ─────────────────────────────────────────────
    console.log('\n' + '═'.repeat(70));
    console.log('PROOF — before / after');
    console.log('═'.repeat(70));
    const fmt = (n: any) => `$${Number(n || 0).toFixed(2)}`;
    console.log('Field'.padEnd(22) + 'BEFORE'.padStart(14) + 'AFTER'.padStart(14) + '   Δ');
    console.log('-'.repeat(60));
    for (const f of ['Deposit1', 'dm_TotalDeposit', 'dm_OverShort'] as const) {
      const a = Number(before[f] || 0);
      const b = Number(after[f]  || 0);
      const delta = b - a;
      console.log(
        f.padEnd(22) +
        fmt(a).padStart(14) +
        fmt(b).padStart(14) +
        `   ${delta >= 0 ? '+' : ''}${delta.toFixed(2)}`,
      );
    }

    const fixed =
      Math.abs(Number(after.Deposit1 || 0) - expectedDeposit) < 0.01 &&
      Math.abs(Number(after.dm_OverShort || 0)) < 0.01;
    console.log('\n' + (fixed
      ? `✓ DEPOSIT-WRITE FIX PROVEN — Deposit1 = $${expectedDeposit.toFixed(2)}, dm_OverShort recalculated to $0.00`
      : '✗ Deposit write did not produce expected result'));
    console.log(`  (Row remains Unapproved; click in R365 UI or run full pipeline to approve.)`);

    process.exit(fixed ? 0 : 1);
  } finally {
    await browser.close().catch(() => {});
  }
})().catch(e => { console.error('FATAL:', e?.message ?? e); process.exit(1); });
