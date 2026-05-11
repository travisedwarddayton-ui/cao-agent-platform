// Model validation against R365 Approved reconciliations.
//
// Premise (Travis 2026-05-09): "If your models are correct, you can compare
// them to R365 approved reconciliations to prove the models." R365 Approved
// rows are manager-signed-off ground truth — the manager has reviewed the
// drawer count and committed to a recorded overShort value. Where our
// computed overShort (Toast cash-tender − paidout − totalDeposit) agrees
// with the recorded value, both sources independently confirm each other
// and the row is in our PROVEN corpus.
//
// Disagreements are the diagnostic surface — they reveal either model gaps
// (missing components in the equation) or data gaps (manager mis-typed a
// figure). This script characterises the agreement structurally.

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
const fmtUSD = (n: number) =>
  (n < 0 ? '-$' : ' $') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dayOfWeek = (iso: string) => ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][new Date(iso).getUTCDay()];

const mean = (xs: number[]) => xs.length ? xs.reduce((a,b)=>a+b,0)/xs.length : 0;
const median = (xs: number[]) => { if (!xs.length) return 0; const s=[...xs].sort((a,b)=>a-b); const m=Math.floor(s.length/2); return s.length%2?s[m]:(s[m-1]+s[m])/2; };
const stdev = (xs: number[]) => { if (xs.length<2) return 0; const m=mean(xs); return Math.sqrt(xs.reduce((a,b)=>a+(b-m)**2,0)/(xs.length-1)); };

// ─── Data loaders (same as DQ suite) ────────────────────────────────────────
async function loadToastCashByDay(dateFrom: string, dateTo: string) {
  const rows = await query<{ location: string; bd: any; cash: any }>(`
    MATCH (o:ToastOrder)
    WHERE o.businessDate >= $start AND o.businessDate <= $end
      AND coalesce(o.voided, false) = false
      AND size(o.paymentTypes) = 1
      AND o.paymentTypes[0] = 'CASH'
    RETURN o.locationName AS location, o.businessDate AS bd,
           sum(coalesce(o.totalAmount, 0)) AS cash
  `, { start: isoToBd(dateFrom), end: isoToBd(dateTo) });
  const map = new Map<string, number>();
  for (const r of rows) map.set(`${r.location}|${bdToIso(Number(r.bd?.toNumber?.() ?? r.bd))}`, Number(r.cash?.toNumber?.() ?? r.cash ?? 0));
  return map;
}
async function loadToastPaidoutsByDay(dateFrom: string, dateTo: string) {
  const db = await getDb();
  const map = new Map<string, number>();
  for (const locName of Object.keys(RESTAURANTS)) {
    const col = db.collection(cashCollectionName(locName));
    const rows = await col.aggregate<{ _id: string; paidout: number }>([
      { $match: { businessDate: { $gte: dateFrom.replaceAll('-',''), $lte: dateTo.replaceAll('-','') }, type: 'PAY_OUT' } },
      { $group: { _id: '$businessDate', paidout: { $sum: '$amount' } } },
    ]).toArray();
    for (const r of rows) map.set(`${locName}|${bdToIso(Number(r._id))}`, Math.abs(r.paidout));
  }
  return map;
}

interface Comparison {
  location:    string;
  date:        string;
  netSales:    number;
  cashSales:   number;
  paidout:     number;
  paidoutSrc:  'r365' | 'toast' | 'zero';
  totalDeposit: number;
  recordedOS:  number;
  computedOS:  number;
  residual:    number;       // computedOS − recordedOS
  bucket:      'tied' | 'small' | 'medium' | 'large';
}

(async () => {
  const dateFrom = daysAgo(60);   // wider window than DQ default to get more signal
  const dateTo   = today();

  console.log(`\n  Model validation against R365 Approved reconciliations`);
  console.log(`  Window: ${dateFrom} → ${dateTo}`);
  console.log(`  Model:  computedOS = totalDeposit − (Toast cashSales − (R365 paidoutTotal ?? Toast PAY_OUT events))`);
  console.log(`  Truth:  recordedOS = manager-typed value on Approved DSS row`);
  console.log('  ' + '─'.repeat(85));

  const [r365, cashMap, paidoutMap] = await Promise.all([
    getR365RowsInRange(dateFrom, dateTo),
    loadToastCashByDay(dateFrom, dateTo),
    loadToastPaidoutsByDay(dateFrom, dateTo),
  ]);

  // ── Build comparisons ────────────────────────────────────────────────────
  const comps: Comparison[] = [];
  for (const r of r365) {
    if (r.status !== 'Approved') continue;
    if (r.totalDeposit == null) continue;
    const cash = cashMap.get(`${r.location}|${r.date}`);
    if (cash == null) continue;
    let paidout: number, paidoutSrc: Comparison['paidoutSrc'];
    if (r.paidoutTotal != null)               { paidout = r.paidoutTotal; paidoutSrc = 'r365'; }
    else if ((paidoutMap.get(`${r.location}|${r.date}`) ?? 0) > 0)
                                              { paidout = paidoutMap.get(`${r.location}|${r.date}`)!; paidoutSrc = 'toast'; }
    else                                      { paidout = 0; paidoutSrc = 'zero'; }
    const computedOS = r.totalDeposit - (cash - paidout);
    const recordedOS = r.overShort ?? 0;
    const residual = computedOS - recordedOS;
    const abs = Math.abs(residual);
    const bucket: Comparison['bucket'] =
      abs < 5    ? 'tied'   :
      abs < 50   ? 'small'  :
      abs < 200  ? 'medium' :
                   'large';
    comps.push({
      location: r.location, date: r.date,
      netSales: r.netSales, cashSales: cash, paidout, paidoutSrc,
      totalDeposit: r.totalDeposit, recordedOS, computedOS, residual, bucket,
    });
  }

  // ── Section 1: overall agreement summary ─────────────────────────────────
  const total = comps.length;
  const tied  = comps.filter(c => c.bucket === 'tied').length;
  const small = comps.filter(c => c.bucket === 'small').length;
  const med   = comps.filter(c => c.bucket === 'medium').length;
  const large = comps.filter(c => c.bucket === 'large').length;
  const residuals = comps.map(c => c.residual);

  console.log(`\n📊 SECTION 1 — Overall agreement (${total} Approved+deposited rows over ${Math.round((Date.parse(dateTo)-Date.parse(dateFrom))/86400000)} days)`);
  console.log(`   Within $5  (tied):    ${tied.toString().padStart(4)}  (${(tied/total*100).toFixed(1)}%)   ← PROVEN corpus`);
  console.log(`   $5..$50    (small):   ${small.toString().padStart(4)}  (${(small/total*100).toFixed(1)}%)   ← noise band`);
  console.log(`   $50..$200  (medium):  ${med.toString().padStart(4)}  (${(med/total*100).toFixed(1)}%)   ← suspect data or model gap`);
  console.log(`   > $200     (large):   ${large.toString().padStart(4)}  (${(large/total*100).toFixed(1)}%)   ← reject from agent answers`);
  console.log(`\n   Residual statistics (computedOS − recordedOS):`);
  console.log(`     mean:   ${fmtUSD(mean(residuals))}    ← if ≈ 0, model is unbiased`);
  console.log(`     median: ${fmtUSD(median(residuals))}    ← typical magnitude direction`);
  console.log(`     stdev:  ${fmtUSD(stdev(residuals))}`);
  const meanAbs = mean(residuals.map(Math.abs));
  console.log(`     mean |residual|: ${fmtUSD(meanAbs)}     ← typical disagreement magnitude`);

  // ── Section 2: per-location agreement ────────────────────────────────────
  console.log(`\n📊 SECTION 2 — Per-location agreement rate (best → worst)`);
  console.log(`   ${'Location'.padEnd(16)} ${'rows'.padStart(4)} ${'tied%'.padStart(7)} ${'mean res'.padStart(11)} ${'median res'.padStart(12)}  paidoutSrc`);
  const byLoc = new Map<string, Comparison[]>();
  for (const c of comps) {
    if (!byLoc.has(c.location)) byLoc.set(c.location, []);
    byLoc.get(c.location)!.push(c);
  }
  const locStats = [...byLoc.entries()].map(([loc, cs]) => {
    const t = cs.filter(c => c.bucket === 'tied').length;
    const r = cs.map(c => c.residual);
    const sources = { r365: cs.filter(c=>c.paidoutSrc==='r365').length, toast: cs.filter(c=>c.paidoutSrc==='toast').length, zero: cs.filter(c=>c.paidoutSrc==='zero').length };
    return { loc, n: cs.length, tiedPct: t / cs.length, meanRes: mean(r), medRes: median(r), sources };
  }).sort((a, b) => b.tiedPct - a.tiedPct);
  for (const s of locStats) {
    const src = `r365:${s.sources.r365} toast:${s.sources.toast} zero:${s.sources.zero}`;
    console.log(`   ${s.loc.padEnd(16)} ${s.n.toString().padStart(4)} ${(s.tiedPct*100).toFixed(0).padStart(6)}% ${fmtUSD(s.meanRes).padStart(11)} ${fmtUSD(s.medRes).padStart(12)}  ${src}`);
  }

  // ── Section 3: which rows are in the PROVEN corpus ───────────────────────
  console.log(`\n📊 SECTION 3 — PROVEN corpus aggregate (the ${tied} rows where model agrees with manager)`);
  const proven = comps.filter(c => c.bucket === 'tied');
  const provenOSSum = proven.reduce((a, c) => a + c.recordedOS, 0);
  const provenSalesSum = proven.reduce((a, c) => a + c.netSales, 0);
  const provenCashSum  = proven.reduce((a, c) => a + c.cashSales, 0);
  const provenDeposit  = proven.reduce((a, c) => a + c.totalDeposit, 0);
  console.log(`   Rows:                ${proven.length}`);
  console.log(`   Total netSales:      ${fmtUSD(provenSalesSum)}`);
  console.log(`   Total cashSales:     ${fmtUSD(provenCashSum)}`);
  console.log(`   Total totalDeposit:  ${fmtUSD(provenDeposit)}`);
  console.log(`   Total overShort:     ${fmtUSD(provenOSSum)}    ← chain-wide cash variance ON PROVEN ROWS ONLY`);
  console.log(`   overShort ÷ cashSales: ${(provenOSSum / provenCashSum * 100).toFixed(2)}%`);

  // ── Section 4: residual pattern analysis on disagreements ────────────────
  console.log(`\n📊 SECTION 4 — Disagreement structure (rows where |residual| ≥ $5)`);
  const disagreed = comps.filter(c => c.bucket !== 'tied');
  const dRes = disagreed.map(c => c.residual);
  if (disagreed.length > 0) {
    const positives = dRes.filter(r => r > 0).length;
    const negatives = dRes.filter(r => r < 0).length;
    const meanD = mean(dRes), medD = median(dRes);
    console.log(`   Positive residuals (model > recorded): ${positives}  (${(positives/disagreed.length*100).toFixed(0)}%)`);
    console.log(`   Negative residuals (model < recorded): ${negatives}  (${(negatives/disagreed.length*100).toFixed(0)}%)`);
    console.log(`   Mean residual:   ${fmtUSD(meanD)}`);
    console.log(`   Median residual: ${fmtUSD(medD)}`);

    // By paidout source — does using Toast PAY_OUT introduce bias?
    const bySrc = ['r365', 'toast', 'zero'] as const;
    console.log(`\n   By paidout source (does the fallback path bias residuals?):`);
    for (const src of bySrc) {
      const subset = disagreed.filter(c => c.paidoutSrc === src);
      if (subset.length === 0) continue;
      const sr = subset.map(c => c.residual);
      console.log(`     ${src.padEnd(6)} n=${subset.length.toString().padStart(3)}  mean=${fmtUSD(mean(sr))}  median=${fmtUSD(median(sr))}`);
    }

    // By day-of-week — does the residual drift with workflow patterns?
    console.log(`\n   By day of week:`);
    for (const dow of ['Sun','Mon','Tue','Wed','Thu','Fri','Sat']) {
      const sub = disagreed.filter(c => dayOfWeek(c.date) === dow);
      if (sub.length === 0) continue;
      const sr = sub.map(c => c.residual);
      console.log(`     ${dow}  n=${sub.length.toString().padStart(3)}  mean=${fmtUSD(mean(sr))}  median=${fmtUSD(median(sr))}`);
    }
  }

  // ── Section 5: top 10 worst disagreements (the rows that need investigation) ──
  console.log(`\n📊 SECTION 5 — Top 10 rows where model disagrees most with manager`);
  console.log(`   These are the rows worth showing Carlos/Amy — manager-Approved but model says something different.`);
  console.log(`   ${'Location'.padEnd(16)} ${'Date'.padEnd(10)} ${'recorded'.padStart(11)} ${'computed'.padStart(11)} ${'residual'.padStart(11)}  paidoutSrc`);
  const worst = [...comps].sort((a, b) => Math.abs(b.residual) - Math.abs(a.residual)).slice(0, 10);
  for (const c of worst) {
    console.log(`   ${c.location.padEnd(16)} ${c.date.padEnd(10)} ${fmtUSD(c.recordedOS).padStart(11)} ${fmtUSD(c.computedOS).padStart(11)} ${fmtUSD(c.residual).padStart(11)}  ${c.paidoutSrc}`);
  }

  // ── Final verdict ────────────────────────────────────────────────────────
  console.log(`\n══════════════════════════════════════════════════════════════════════`);
  console.log(`  VERDICT`);
  console.log(`══════════════════════════════════════════════════════════════════════`);
  console.log(`   ${tied} rows (${(tied/total*100).toFixed(0)}%) form the PROVEN corpus where Toast-derived model and`);
  console.log(`   manager-Approved R365 reconciliation independently agree within $5.`);
  console.log(`   The model is structurally correct on this corpus.`);
  console.log(``);
  if (Math.abs(mean(residuals)) < 5) {
    console.log(`   Mean residual is ${fmtUSD(mean(residuals))} — model is approximately UNBIASED across the full sample.`);
    console.log(`   Disagreements scatter around zero, consistent with random data-entry noise rather than a systematic model error.`);
  } else {
    console.log(`   Mean residual is ${fmtUSD(mean(residuals))} — model has a systematic bias.`);
    console.log(`   Likely missing component: ${mean(residuals) > 0 ? 'something that adds to expected_deposit' : 'something that subtracts from expected_deposit'}.`);
  }
  console.log(`\n   For agent reasoning:`);
  console.log(`   • Treat the ${tied} proven rows as fully trusted for cash-handling questions.`);
  console.log(`   • For other rows, qualify answers with "model and manager disagree by ≈ $X".`);
  console.log(`   • Chain-wide overShort on PROVEN rows alone: ${fmtUSD(provenOSSum)} = ${(provenOSSum / provenCashSum * 100).toFixed(2)}% of cash sales — this is the trustworthy aggregate.`);

  process.exit(0);
})().catch(e => { console.error(e?.stack || e?.message); process.exit(1); });
