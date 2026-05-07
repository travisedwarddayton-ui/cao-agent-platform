// Toast-only self-coherence check across multiple stores for one date.
// Runs the closed-loop top-line identity:
//   Σ(payment.amount + payment.tipAmount) net of refunds === Σ(check.totalAmount)
// excluding voided checks/payments. Independent of R365 — used to verify
// the date-fix worked by comparing variance against the prior buggy run.
//
// Usage: tsx scripts/toast-coherence-check.ts <date> [loc1,loc2,...]

import 'dotenv/config';
import { fetchOrders, fetchCashEntries, RESTAURANTS } from '../src/toast/client.js';
import { isoToBusinessDate } from '../src/toast/ingest.js';

const date = process.argv[2];
if (!date) { console.error('usage: tsx scripts/toast-coherence-check.ts <date> [loc1,loc2,...]'); process.exit(2); }
const locArg = process.argv[3];
const stores = locArg
  ? locArg.split(',').map(s => s.trim())
  : ['Quail Roost', 'Pinecrest', 'Coral Way', 'Sunset', 'Hallandale', 'Tampa', 'Islamorada'];

const r = (n: number) => Math.round(n * 100) / 100;

(async () => {
  const bd = String(isoToBusinessDate(date));
  console.log(`date=${date}  businessDate=${bd}\n`);
  console.log(
    'Store'.padEnd(15) + 'Orders'.padStart(7) + 'Net'.padStart(11) +
    'Billed'.padStart(11) + 'Coll'.padStart(11) + 'CohΔ'.padStart(10) +
    'Tol'.padStart(9) + ' Verdict' + '  Voids',
  );
  console.log('-'.repeat(95));
  let passCount = 0, failCount = 0;

  for (const loc of stores) {
    const guid = RESTAURANTS[loc];
    if (!guid) { console.log(`${loc.padEnd(15)} no-guid`); continue; }

    try {
      const [orders] = await Promise.all([
        fetchOrders(guid, bd),
        fetchCashEntries(guid, bd),
      ]);
      let net = 0, tax = 0, total = 0, pmts = 0, tips = 0, refunds = 0;
      let voidedChecks = 0, voidedPmts = 0;

      for (const o of orders as any[]) {
        if (o.voided) continue;
        for (const c of (o.checks ?? [])) {
          if (c.voided || c.deleted) { voidedChecks++; continue; }
          net   += Number(c.amount ?? 0);
          tax   += Number(c.taxAmount ?? 0);
          total += Number(c.totalAmount ?? 0);
          for (const p of (c.payments ?? [])) {
            if (p.voidInfo) { voidedPmts++; continue; }
            const amt = Number(p.amount ?? 0);
            const tip = Number(p.tipAmount ?? 0);
            const ref = Number(p.refundAmount ?? 0);
            pmts    += amt - ref;
            tips    += tip;
            refunds += ref;
          }
        }
      }

      const billed    = r(total);
      const collected = r(pmts + tips);
      const coh       = r(collected - billed);
      const tolerance = r(Math.max(10, net * 0.0025));
      const verdict   = Math.abs(coh) <= tolerance ? 'PASS' : 'FAIL';
      if (verdict === 'PASS') passCount++; else failCount++;
      const f = (n: number) => `$${n.toFixed(2)}`;
      console.log(
        loc.padEnd(15) +
        String(orders.length).padStart(7) +
        f(r(net)).padStart(11) +
        f(billed).padStart(11) +
        f(collected).padStart(11) +
        f(coh).padStart(10) +
        f(tolerance).padStart(9) +
        ` ${verdict.padEnd(7)}` +
        ` ${voidedChecks}c/${voidedPmts}p`,
      );
    } catch (e: any) {
      console.log(`${loc.padEnd(15)} ERROR ${e.message}`);
    }
  }
  console.log('-'.repeat(95));
  console.log(`PASS: ${passCount} · FAIL: ${failCount}  (tolerance = max($10, 0.25% of toast net))`);
})().catch(e => { console.error('FATAL:', e?.message ?? e); process.exit(1); });
