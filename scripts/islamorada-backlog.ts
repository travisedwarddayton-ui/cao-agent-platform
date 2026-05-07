// Project the new tolerance gate against Islamorada's full unapproved
// backlog, so we can count how many of the 22 in-progress rows would
// pass on the Toast self-coherence side. Independent of R365 — useful
// for sizing the recoverable workload before running the full gate.

import 'dotenv/config';
import { fetchOrders, RESTAURANTS } from '../src/toast/client.js';
import { isoToBusinessDate } from '../src/toast/ingest.js';

const DATES = [
  '2026-04-14', '2026-04-15', '2026-04-16', '2026-04-17', '2026-04-18',
  '2026-04-19', '2026-04-20', '2026-04-21', '2026-04-22', '2026-04-23',
  '2026-04-24', '2026-04-25', '2026-04-26', '2026-04-27', '2026-04-28',
  '2026-04-29', '2026-04-30', '2026-05-01', '2026-05-02', '2026-05-03',
  '2026-05-04', '2026-05-05',
];

const r = (n: number) => Math.round(n * 100) / 100;

(async () => {
  const guid = RESTAURANTS['Islamorada'];
  if (!guid) { console.error('no Islamorada GUID'); process.exit(1); }

  console.log('Date'.padEnd(13) + 'Orders'.padStart(7) + 'Net'.padStart(11) + 'Billed'.padStart(11) + 'Coll'.padStart(11) + 'CohΔ'.padStart(10) + 'Tol'.padStart(9) + ' Verdict');
  console.log('-'.repeat(85));

  let pass = 0, fail = 0;
  for (const date of DATES) {
    const bd = String(isoToBusinessDate(date));
    try {
      const orders = await fetchOrders(guid, bd);
      let net = 0, total = 0, pmts = 0, tips = 0;
      let voidedChecks = 0, voidedPmts = 0;
      for (const o of orders as any[]) {
        if (o.voided) continue;
        for (const c of (o.checks ?? [])) {
          if (c.voided || c.deleted) { voidedChecks++; continue; }
          net   += Number(c.amount      ?? 0);
          total += Number(c.totalAmount ?? 0);
          for (const p of (c.payments ?? [])) {
            if (p.voidInfo) { voidedPmts++; continue; }
            const amt = Number(p.amount       ?? 0);
            const tip = Number(p.tipAmount    ?? 0);
            const ref = Number(p.refundAmount ?? 0);
            pmts += amt - ref;
            tips += tip;
          }
        }
      }
      const billed    = r(total);
      const collected = r(pmts + tips);
      const coh       = r(collected - billed);
      const tol       = r(Math.max(10, net * 0.0025));
      const verdict   = Math.abs(coh) <= tol ? 'PASS' : 'FAIL';
      if (verdict === 'PASS') pass++; else fail++;
      const f = (n: number) => `$${n.toFixed(2)}`;
      console.log(
        date.padEnd(13) +
        String(orders.length).padStart(7) +
        f(r(net)).padStart(11) +
        f(billed).padStart(11) +
        f(collected).padStart(11) +
        f(coh).padStart(10) +
        f(tol).padStart(9) +
        ` ${verdict}`,
      );
    } catch (e: any) {
      console.log(`${date.padEnd(13)} ERROR ${e.message}`);
      fail++;
    }
  }

  console.log('-'.repeat(85));
  console.log(`PASS: ${pass} · FAIL: ${fail}  (out of ${DATES.length})`);
})().catch(e => { console.error('FATAL:', e?.message ?? e); process.exit(1); });
