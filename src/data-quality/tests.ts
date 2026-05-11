// Data Quality test suite — 15 tests across 5 dimensions.
//
// Each test isolates one specific failure mode that has, in production,
// caused an agent to give a wrong or misleading answer. The output of the
// suite becomes a report the agents are required to consult before any
// data-sensitive answer.
//
// Dimensions:
//   coherence    — rows/sources internally consistent
//   validity     — values in expected ranges, types correct
//   timeliness   — current relative to expected cadence
//   centrality   — distributions sane (mean/median/stdev plausible)
//   completeness — required fields filled, no time-series gaps

import { query } from '../graph/driver.js';
import { getDb } from '../db/mongo.js';
import { getR365RowsInRange } from '../r365/store.js';
import { getDailyRevenue } from '../toast/schema.js';
import { RESTAURANTS } from '../toast/client.js';
import { cashCollectionName } from '../bakery/cash_store.js';
import type { DQResult, DQReport, DQDimension, DQStatus } from './types.js';

const today  = () => new Date().toISOString().slice(0, 10);
const daysAgo = (d: number) => new Date(Date.now() - d * 86400000).toISOString().slice(0, 10);
const isoToBd = (iso: string) => Number(iso.replaceAll('-', ''));
const bdToIso = (bd: number): string => { const s = String(bd); return `${s.slice(0,4)}-${s.slice(4,6)}-${s.slice(6,8)}`; };

// ─── Stat helpers ────────────────────────────────────────────────────────────
function mean(xs: number[]): number  { return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0; }
function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
}
function statusFromScore(score: number): DQStatus {
  if (score >= 0.85) return 'pass';
  if (score >= 0.55) return 'warn';
  return 'fail';
}

// ─── 30-day rolling window: load once, share across tests ────────────────────
async function loadWindow(windowDays: number) {
  const dateFrom = daysAgo(windowDays);
  const dateTo   = today();
  const [r365, toastRows, toastCash, toastEntryAdj, toastCloseouts] = await Promise.all([
    getR365RowsInRange(dateFrom, dateTo).catch(() => []),
    getDailyRevenue(isoToBd(dateFrom), isoToBd(dateTo)).catch(() => []),
    loadToastCashByDay(dateFrom, dateTo).catch(() => new Map<string, number>()),
    loadToastEntryAdjustmentsByDay(dateFrom, dateTo).catch(() => new Map<string, number>()),
    loadToastCloseoutsByDay(dateFrom, dateTo).catch(() => new Map<string, number>()),
  ]);
  // Toast lookup: { "location|YYYY-MM-DD" → revenue }
  const toastMap = new Map<string, number>();
  for (const row of toastRows as any[]) {
    const date = bdToIso(Number(row.date));
    if (date < dateFrom || date > dateTo) continue;
    const key = `${row.location}|${date}`;
    toastMap.set(key, (toastMap.get(key) || 0) + Number(row.revenue || 0));
  }
  return { r365, toastMap, toastCash, toastEntryAdj, toastCloseouts, dateFrom, dateTo };
}

/** Cash-only Toast sales per (location, date) — sum of pure-CASH-tender
 *  orders. Used as the correct sales-side input for the DSS cash equation
 *  (credit-card sales deposit to merchant account separately). */
async function loadToastCashByDay(dateFrom: string, dateTo: string): Promise<Map<string, number>> {
  const rows = await query<{ location: string; bd: any; cash: any }>(`
    MATCH (o:ToastOrder)
    WHERE o.businessDate >= $start AND o.businessDate <= $end
      AND coalesce(o.voided, false) = false
      AND size(o.paymentTypes) = 1
      AND o.paymentTypes[0] = 'CASH'
    RETURN o.locationName AS location,
           o.businessDate AS bd,
           sum(coalesce(o.totalAmount, 0)) AS cash
  `, { start: isoToBd(dateFrom), end: isoToBd(dateTo) });
  const map = new Map<string, number>();
  for (const r of rows) {
    const date = bdToIso(Number(r.bd?.toNumber?.() ?? r.bd));
    const cash = Number(r.cash?.toNumber?.() ?? r.cash ?? 0);
    map.set(`${r.location}|${date}`, cash);
  }
  return map;
}

/** Per-day entry-adjustment sum, MATCHING the production DSS reconciliation
 *  pipeline's expected-deposit formula (dss-workflow.ts:2838-2841):
 *
 *    entryAdjustments = sum(amount) WHERE type != 'CASH_COLLECTED'
 *    expectedDeposit  = totalCashPayments + entryAdjustments
 *
 *  Toast stores amounts with the right sign already (PAY_OUT negative,
 *  CLOSE_OUT_OVERAGE positive, CLOSE_OUT_SHORTAGE negative, CASH_IN
 *  positive, CASH_OUT negative). A signed sum captures every direction
 *  in one term. CASH_COLLECTED is excluded because it's already in the
 *  per-order cash-tender total — including it would double-count.
 *
 *  This is the ACTUAL RULE Carlos has validated against real bank
 *  deposits. The earlier DQ-02 used only PAY_OUT, which is one of five
 *  components — leaving the other four out is what produced ~$237/day
 *  systematic residuals against manager-typed values. */
async function loadToastEntryAdjustmentsByDay(dateFrom: string, dateTo: string): Promise<Map<string, number>> {
  const db = await getDb();
  const map = new Map<string, number>();
  const fromBd = dateFrom.replaceAll('-', '');
  const toBd   = dateTo.replaceAll('-', '');
  for (const locName of Object.keys(RESTAURANTS)) {
    const col = db.collection(cashCollectionName(locName));
    const rows = await col.aggregate<{ _id: string; adj: number }>([
      {
        $match: {
          businessDate: { $gte: fromBd, $lte: toBd },
          type:         { $ne: 'CASH_COLLECTED' },
        },
      },
      { $group: { _id: '$businessDate', adj: { $sum: '$amount' } } },
    ]).toArray();
    for (const r of rows) {
      const date = bdToIso(Number(r._id));
      // Keep the SIGNED sum — the production formula uses it directly.
      map.set(`${locName}|${date}`, r.adj);
    }
  }
  return map;
}

/** Sum of Toast CLOSE_OUT_OVERAGE / CLOSE_OUT_SHORTAGE per (location, date).
 *  These are the manager's drawer-close adjustments — the numbers managers
 *  type into the register at end of shift to declare "drawer was over $X"
 *  or "drawer was short $Y". This is ground truth for the manager's own
 *  reconciliation, captured by Toast independently of R365's DSS form. */
async function loadToastCloseoutsByDay(dateFrom: string, dateTo: string): Promise<Map<string, number>> {
  const db = await getDb();
  const map = new Map<string, number>();
  const fromBd = dateFrom.replaceAll('-', '');
  const toBd   = dateTo.replaceAll('-', '');
  for (const locName of Object.keys(RESTAURANTS)) {
    const col = db.collection(cashCollectionName(locName));
    const rows = await col.aggregate<{ _id: string; net: number }>([
      {
        $match: {
          businessDate: { $gte: fromBd, $lte: toBd },
          type: { $in: ['CLOSE_OUT_OVERAGE', 'CLOSE_OUT_SHORTAGE', 'CLOSE_OUT_EXACT'] },
        },
      },
      // OVERAGE = positive amount, SHORTAGE = negative amount, EXACT = 0.
      // Toast stores them with the sign already correct relative to the
      // manager's perspective, so we sum directly.
      {
        $group: {
          _id: '$businessDate',
          net: {
            $sum: {
              $cond: [
                { $eq: ['$type', 'CLOSE_OUT_OVERAGE'] }, '$amount',
                { $cond: [
                  { $eq: ['$type', 'CLOSE_OUT_SHORTAGE'] }, { $multiply: ['$amount', -1] },
                  0,
                ] },
              ],
            },
          },
        },
      },
    ]).toArray();
    for (const r of rows) {
      const date = bdToIso(Number(r._id));
      map.set(`${locName}|${date}`, r.net);
    }
  }
  return map;
}

// ═══════════════════════════════════════════════════════════════════════════
//   COHERENCE
// ═══════════════════════════════════════════════════════════════════════════

/** DQ-01 — Toast revenue ≈ R365 netSales per (location, date), threshold 1% / $10 */
async function dq01_toastR365SalesMatch(w: Awaited<ReturnType<typeof loadWindow>>): Promise<DQResult> {
  let matched = 0, mismatch = 0, missing = 0;
  const big: Array<{ location: string; date: string; toast: number; r365: number; delta: number }> = [];

  for (const r of w.r365) {
    const toast = w.toastMap.get(`${r.location}|${r.date}`);
    if (toast == null) { missing += 1; continue; }
    const delta  = toast - r.netSales;
    const denom  = Math.max(Math.abs(toast), Math.abs(r.netSales), 1);
    if (Math.abs(delta) <= 10 || Math.abs(delta) / denom <= 0.01) {
      matched += 1;
    } else {
      mismatch += 1;
      if (big.length < 10) big.push({ location: r.location, date: r.date, toast, r365: r.netSales, delta });
    }
  }
  const checked  = matched + mismatch;
  const matchPct = checked > 0 ? matched / checked : 1;
  const score    = matchPct;
  const obs: string[] = [
    `${matched}/${checked} (${(matchPct*100).toFixed(1)}%) days match within tolerance`,
    `${mismatch} location-days where Toast and R365 net sales disagree by > 1% AND > $10`,
    `${missing} R365 days have no Toast counterpart (pre-Toast era or ingest gap)`,
  ];
  if (big.length) obs.push(`Worst delta examples: ${big.slice(0, 3).map(b => `${b.location} ${b.date} Δ=$${b.delta.toFixed(2)}`).join('; ')}`);
  return {
    id: 'DQ-01',
    name: 'Toast↔R365 net-sales coherence',
    dimension: 'coherence',
    status: statusFromScore(score),
    score,
    metrics: { matched, mismatch, missing, matchPct: +matchPct.toFixed(3) },
    observations: obs,
    recommendation: matchPct < 0.9
      ? 'Investigate per-location entry process; Toast wins as source of truth for revenue.'
      : 'Sales-side coherence acceptable — Toast and R365 agree on net sales across the chain.',
    affectsRevenue: true,
  };
}

/** DQ-02 — DSS internal cash equation: overShort ≈ totalDeposit − (cashSales − paidoutTotal)
 *
 * Critical accounting note: the cash equation must use CASH-only sales, not
 * total netSales. Credit-card sales deposit to a merchant account separately
 * and never touch the manager's bank-deposit envelope. Using total netSales
 * (which mixes cash + credit) would compute a phantom shortage equal to the
 * credit-card share of revenue (~80% at CAO).
 *
 * Cash sales are inferred from Toast as `sum(totalAmount)` on pure-CASH-tender
 * orders. Mixed-tender orders (rare: 0–4 per location-day at CAO) are excluded
 * because we don't store per-payment amounts — accuracy >99% in practice. */
async function dq02_dssCashEquationBalance(w: Awaited<ReturnType<typeof loadWindow>>): Promise<DQResult> {
  // Uses the PRODUCTION DSS-reconciliation formula from dss-workflow.ts:2838,
  // which Carlos has validated against real bank deposits:
  //
  //   expectedDeposit = totalCashPayments + entryAdjustments
  //   where entryAdjustments = signed sum of every cash entry whose type
  //   is NOT 'CASH_COLLECTED' (PAY_OUT negative, CLOSE_OUT_OVERAGE positive,
  //   CLOSE_OUT_SHORTAGE negative, CASH_IN positive, CASH_OUT negative).
  //
  // CRITICAL — this test measures TWO different things:
  //   1. depositAgreement: |expectedDeposit − actualTotalDeposit| < $5
  //      → does the formula correctly predict the deposit? (the rule's
  //        primary purpose; this is what the production gate asks)
  //   2. overshortAgreement: |computedOS − recordedOS| < $5
  //      → does the formula's implied overShort match what the manager typed?
  //        (recordedOS is drawer-count noise per R²=0.06 finding;
  //        agreement here is informative but not the formula's job)
  //
  // We score on (1) — that's the rule. (2) is reported for context.
  let checked = 0, depositTied = 0, overshortTied = 0, missingToastCash = 0;
  const depositResiduals: number[] = [];
  const overshortResiduals: number[] = [];
  const examples: Array<{ location: string; date: string; expected: number; actual: number; depositRes: number; overshortRes: number }> = [];

  // Proven corpus = rows where the production formula's expectedDeposit
  // ties to the actual deposit within $5. THIS is the validated subset
  // for cash-handling answers — the rows where the rule demonstrably works.
  let provenSalesSum = 0, provenCashSum = 0, provenDepositSum = 0, provenOSSum = 0;
  const provenByLoc = new Map<string, { rows: number; recordedOSSum: number; cashSalesSum: number }>();

  for (const r of w.r365) {
    if (r.status !== 'Approved') continue;
    if (r.totalDeposit == null) continue;
    const cash = w.toastCash.get(`${r.location}|${r.date}`);
    if (cash == null) { missingToastCash += 1; continue; }
    checked += 1;

    const entryAdj        = w.toastEntryAdj.get(`${r.location}|${r.date}`) ?? 0;
    const expectedDeposit = cash + entryAdj;                       // production formula
    const computedOS      = r.totalDeposit - expectedDeposit;
    const recordedOS      = r.overShort ?? 0;
    const depositRes      = expectedDeposit - r.totalDeposit;       // formula vs reality
    const overshortRes    = computedOS - recordedOS;                // formula-implied OS vs manager OS

    depositResiduals.push(depositRes);
    overshortResiduals.push(overshortRes);

    const depositOk = Math.abs(depositRes) < 5;
    const oshortOk  = Math.abs(overshortRes) < 5;
    if (depositOk)   depositTied   += 1;
    if (oshortOk)    overshortTied += 1;

    if (depositOk) {
      provenSalesSum   += r.netSales;
      provenCashSum    += cash;
      provenDepositSum += r.totalDeposit;
      provenOSSum      += recordedOS;
      const slot = provenByLoc.get(r.location) ?? { rows: 0, recordedOSSum: 0, cashSalesSum: 0 };
      slot.rows          += 1;
      slot.recordedOSSum += recordedOS;
      slot.cashSalesSum  += cash;
      provenByLoc.set(r.location, slot);
    } else if (examples.length < 5) {
      examples.push({ location: r.location, date: r.date, expected: expectedDeposit, actual: r.totalDeposit, depositRes, overshortRes });
    }
  }
  // Score is depositTied — the formula's primary job is predicting the
  // bank deposit. overshortTied is reported in metrics for context.
  const balanced = depositTied;
  const balPct = checked > 0 ? balanced / checked : 1;

  // Persist the proven-corpus snapshot so the agent tool can read it
  // without re-running the suite. Best-effort — failure here doesn't
  // break the test result.
  const provenCorpus = {
    runAt:           new Date().toISOString(),
    windowDays:      Math.round((Date.parse(w.dateTo) - Date.parse(w.dateFrom)) / 86400000),
    dateFrom:        w.dateFrom,
    dateTo:          w.dateTo,
    rows:            balanced,
    sales:           provenSalesSum,
    cashSales:       provenCashSum,
    totalDeposit:    provenDepositSum,
    recordedOS:      provenOSSum,
    overShortPctOfCash: provenCashSum > 0 ? +(provenOSSum / provenCashSum * 100).toFixed(2) : 0,
    byLocation: [...provenByLoc.entries()].map(([location, s]) => ({
      location,
      rows:               s.rows,
      recordedOSSum:      +s.recordedOSSum.toFixed(2),
      cashSalesSum:       +s.cashSalesSum.toFixed(2),
      overShortPctOfCash: s.cashSalesSum > 0 ? +(s.recordedOSSum / s.cashSalesSum * 100).toFixed(2) : 0,
    })).sort((a, b) => b.rows - a.rows),
  };
  try {
    const db = await getDb();
    await db.collection('proven_cash_corpus').deleteMany({});
    await db.collection('proven_cash_corpus').insertOne(provenCorpus as any);
  } catch (err: any) {
    console.warn(`[dq] failed to persist proven_cash_corpus: ${err.message}`);
  }

  return {
    id: 'DQ-02',
    name: 'DSS cash-equation internal balance',
    dimension: 'coherence',
    status: statusFromScore(balPct),
    score: balPct,
    metrics: {
      checkedApprovedRowsWithDeposit:   checked,
      depositPredictionTied:            depositTied,
      depositPredictionPct:             +balPct.toFixed(3),
      depositResidualMeanUSD:           +mean(depositResiduals).toFixed(2),
      depositResidualSigmaUSD:          +stdev(depositResiduals).toFixed(2),
      // Reported but not scored — recordedOS is drawer-count noise.
      overshortAgreementTied:           overshortTied,
      overshortAgreementPct:            +(overshortTied / Math.max(checked, 1)).toFixed(3),
      missingToastCashForJoin:          missingToastCash,
      provenCorpusOverShort:            +provenOSSum.toFixed(2),
      provenCorpusOSPctOfCash:          provenCorpus.overShortPctOfCash,
    },
    observations: [
      `Formula (production, dss-workflow.ts:2838): expectedDeposit = Toast cashSales + signed sum of all cash-drawer entries excluding CASH_COLLECTED.`,
      `PRIMARY METRIC — does the formula predict the actual bank deposit? ${depositTied}/${checked} (${(balPct*100).toFixed(1)}%) of rows tie within $5. Residual σ = $${stdev(depositResiduals).toFixed(0)} chain-wide (this is the empirical noise floor).`,
      `Secondary metric — does the formula's implied overShort match what the manager typed? ${overshortTied}/${checked} (${(overshortTied/Math.max(checked,1)*100).toFixed(1)}%). This is informative but recordedOS is independent drawer-count noise; not part of the score.`,
      `On the proven corpus (${balanced} rows where formula predicts deposit within $5): chain-wide overShort = $${provenOSSum.toFixed(2)} = ${provenCorpus.overShortPctOfCash.toFixed(2)}% of cash sales — the trustworthy cash-variance aggregate.`,
      examples.length
        ? `Sample formula misses: ${examples.slice(0, 3).map(e => `${e.location} ${e.date} expected=$${e.expected.toFixed(2)} actual=$${e.actual.toFixed(2)} Δ=$${e.depositRes.toFixed(2)}`).join('; ')}`
        : 'All checked rows are self-consistent.',
    ],
    recommendation: balPct < 0.5
      ? `Only ${(balPct*100).toFixed(0)}% of Approved rows are validated by both sources. Agents must restrict cash-handling answers to the proven corpus — call get_proven_cash_overshort for the trustworthy aggregate. Disagreement on the rest is a missing-equation-component or off-system-cash-flow signal worth investigating with Carlos.`
      : `${(balPct*100).toFixed(0)}% of Approved rows are validated by independent Toast model + R365 manager sign-off. Agents can quote overShort directly on these rows; for non-proven rows, qualify with "model and manager disagree by $X".`,
    affectsCash: true,
  };
}

/** DQ-03 — Chain-wide *computed* overShort directional balance.
 *
 *  Uses the same math as DQ-02 (cash-tender sales − effective paidout − totalDeposit)
 *  rather than R365's manager-typed overShort. This isolates cash-handling
 *  signal from data-entry signal: if managers are entering recordedOS as
 *  approximations of small noticed shortages, that's not the same thing as
 *  the actual cash flow ledger. By computing OS from machine-collected
 *  Toast cash + Toast PAID_OUT + recorded totalDeposit, we get a chain-wide
 *  signal that reflects the data, not the data-entry habits. */
async function dq03_chainwideOvershortDirection(w: Awaited<ReturnType<typeof loadWindow>>): Promise<DQResult> {
  const byLoc = new Map<string, number>();
  let evaluated = 0;
  for (const r of w.r365) {
    if (r.status !== 'Approved') continue;
    if (r.totalDeposit == null) continue;
    const cash = w.toastCash.get(`${r.location}|${r.date}`);
    if (cash == null) continue;
    // Production formula — same as DQ-02. The signed entry-adjustment sum
    // captures every cash-flow direction (paidouts, drawer overages,
    // shortages, in/out events) in one term.
    const entryAdj   = w.toastEntryAdj.get(`${r.location}|${r.date}`) ?? 0;
    const computedOS = r.totalDeposit - (cash + entryAdj);
    byLoc.set(r.location, (byLoc.get(r.location) ?? 0) + computedOS);
    evaluated += 1;
  }
  const sums = [...byLoc.values()];
  const positives = sums.filter(s => s > 0).length;
  const negatives = sums.filter(s => s < 0).length;
  const total = sums.length || 1;
  const balance = Math.min(positives, negatives) / total;
  const score = balance * 2;
  const direction = positives > negatives * 3 ? 'systematic_positive' :
                    negatives > positives * 3 ? 'systematic_negative' : 'mixed';
  return {
    id: 'DQ-03',
    name: 'Chain-wide computed-overShort directional balance',
    dimension: 'coherence',
    status: statusFromScore(score),
    score,
    metrics: {
      rowsEvaluated:            evaluated,
      locationsWithPositiveSum: positives,
      locationsWithNegativeSum: negatives,
      totalLocations:           sums.length,
      chainwideAggregateUSD:    +sums.reduce((a, b) => a + b, 0).toFixed(2),
      direction,
    },
    observations: [
      `Computed overShort = totalDeposit − (Toast cashSales + signed entry-adjustments) — matches production formula, across ${evaluated} Approved+deposited rows.`,
      `${positives} locations have positive cumulative computed-OS, ${negatives} negative across ${total} locations.`,
      direction === 'systematic_negative'
        ? 'Chain skews negative even with the production formula. Cash tip pulls / employee meal cash leaving the drawer without a register entry are the most likely cause. Treat as data-hygiene, not theft.'
        : direction === 'systematic_positive'
        ? 'Chain-wide positive computed-OS — deposits exceed expected. Likely a cash-counting-up-error pattern or unrecorded cash inflows.'
        : 'Mix of directions across locations — coherent with random cash-handling noise. The chain ledger is internally consistent under the production formula.',
    ],
    recommendation: direction === 'mixed'
      ? 'Coherence is healthy. Individual location outliers can be examined via check_data_coherence.'
      : 'Investigate the gap between Toast register events and the manager\'s drawer-counting workflow. The systematic direction reveals which side is being under-recorded.',
    affectsCash: true,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
//   VALIDITY
// ═══════════════════════════════════════════════════════════════════════════

/** DQ-04 — R365 row field types & format conformance */
async function dq04_r365FieldValidity(w: Awaited<ReturnType<typeof loadWindow>>): Promise<DQResult> {
  let total = 0, badStatus = 0, badDate = 0, badNumeric = 0;
  for (const r of w.r365) {
    total += 1;
    if (r.status !== 'Approved' && r.status !== 'In Progress') badStatus += 1;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date)) badDate += 1;
    if (typeof r.netSales !== 'number' || isNaN(r.netSales) ||
        typeof r.overShort !== 'number' || isNaN(r.overShort)) badNumeric += 1;
  }
  const validity = total > 0 ? 1 - (badStatus + badDate + badNumeric) / (total * 3) : 1;
  return {
    id: 'DQ-04',
    name: 'R365 row schema validity',
    dimension: 'validity',
    status: statusFromScore(validity),
    score: validity,
    metrics: { totalRows: total, badStatus, badDate, badNumeric, validityScore: +validity.toFixed(3) },
    observations: [
      `Checked ${total} rows for status enum, ISO date format, numeric netSales/overShort.`,
      `Failures — status: ${badStatus}, date: ${badDate}, numeric: ${badNumeric}.`,
    ],
    recommendation: validity < 0.99
      ? 'Investigate ingest pipeline — a malformed row should never land in r365_rows.'
      : 'R365 schema integrity is intact at the row level.',
    affectsRevenue: true,
    affectsCash: true,
    affectsLabor: true,
  };
}

/** DQ-05 — Toast order amount sanity (non-negative, valid businessDate, voided flag consistent) */
async function dq05_toastOrderValidity(): Promise<DQResult> {
  const r = await query<{ total: any; negRev: any; outOfRange: any; nonBoolVoided: any }>(`
    MATCH (o:ToastOrder)
    WHERE o.businessDate >= $start AND o.businessDate <= $end
    RETURN count(o)                                                                 AS total,
           count(CASE WHEN o.revenue < 0 THEN 1 END)                                AS negRev,
           count(CASE WHEN o.businessDate < 20200101 OR o.businessDate > 20300101 THEN 1 END) AS outOfRange,
           count(CASE WHEN NOT(o.voided IS NULL OR o.voided = true OR o.voided = false) THEN 1 END) AS nonBoolVoided
  `, { start: 20240101, end: 20301231 });
  const total = Number(r[0]?.total?.toNumber?.() ?? 0);
  const neg   = Number(r[0]?.negRev?.toNumber?.() ?? 0);
  const oor   = Number(r[0]?.outOfRange?.toNumber?.() ?? 0);
  const nbv   = Number(r[0]?.nonBoolVoided?.toNumber?.() ?? 0);
  const errors = neg + oor + nbv;
  const score  = total > 0 ? 1 - errors / total : 1;
  return {
    id: 'DQ-05',
    name: 'Toast order field validity',
    dimension: 'validity',
    status: statusFromScore(score),
    score,
    metrics: { total, negativeRevenue: neg, outOfRangeBusinessDate: oor, nonBooleanVoided: nbv, validityScore: +score.toFixed(5) },
    observations: [
      `Inspected ${total.toLocaleString()} ToastOrder nodes from 2024 forward.`,
      `Negative revenue: ${neg}. Out-of-range businessDate: ${oor}. Non-boolean voided: ${nbv}.`,
    ],
    recommendation: errors === 0
      ? 'Toast ingest is producing schema-valid rows.'
      : 'Patch the Toast ingest transformer for the offending fields; raw POS data is rarely the root cause.',
    affectsRevenue: true,
  };
}

/** DQ-06 — Email uid uniqueness per account + non-empty */
async function dq06_emailUidUniqueness(): Promise<DQResult> {
  const r = await query<{ totalEmails: any; emptyUid: any; dupePairs: any }>(`
    MATCH (e:Email)
    WITH count(e) AS totalEmails, count(CASE WHEN e.uid IS NULL OR e.uid = '' THEN 1 END) AS emptyUid
    OPTIONAL MATCH (a:EmailAccount)-[:HAS_EMAIL]->(e1:Email)
    OPTIONAL MATCH (a)-[:HAS_EMAIL]->(e2:Email)
    WHERE e1.uid = e2.uid AND id(e1) < id(e2)
    RETURN totalEmails, emptyUid, count(DISTINCT e1) AS dupePairs
  `);
  const total = Number(r[0]?.totalEmails?.toNumber?.() ?? 0);
  const empty = Number(r[0]?.emptyUid?.toNumber?.() ?? 0);
  const dupes = Number(r[0]?.dupePairs?.toNumber?.() ?? 0);
  const score = total > 0 ? 1 - (empty + dupes) / total : 1;
  return {
    id: 'DQ-06',
    name: 'Email uid integrity',
    dimension: 'validity',
    status: statusFromScore(score),
    score,
    metrics: { totalEmails: total, emptyUid: empty, duplicateUidPairsPerAccount: dupes },
    observations: [
      `Inspected ${total.toLocaleString()} Email nodes for uid uniqueness within each EmailAccount.`,
      `Empty uids: ${empty}. Duplicate uid pairs within a single account: ${dupes}.`,
    ],
    recommendation: empty + dupes === 0
      ? 'Email uid integrity is clean — RAG and dedup logic can rely on uid as primary key.'
      : 'Backfill uids for legacy rows or de-dupe per account; otherwise email RAG may surface the same message twice.',
    affectsEmail: true,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
//   TIMELINESS
// ═══════════════════════════════════════════════════════════════════════════

/** DQ-07 — R365 freshness — max(date) within 1 day of today */
async function dq07_r365Freshness(w: Awaited<ReturnType<typeof loadWindow>>): Promise<DQResult> {
  const dates = w.r365.map(r => r.date).sort();
  const latest = dates[dates.length - 1] ?? null;
  const todayIso = today();
  let lagDays = 0;
  if (latest) {
    lagDays = Math.round((Date.parse(todayIso) - Date.parse(latest)) / 86400000);
  }
  // 0-1 days lag = pass, 2-5 = warn, 6+ = fail
  const score = latest ? Math.max(0, 1 - lagDays / 7) : 0;
  return {
    id: 'DQ-07',
    name: 'R365 freshness',
    dimension: 'timeliness',
    status: statusFromScore(score),
    score,
    metrics: { latestDate: latest ?? '(none)', lagDays },
    observations: [
      `Latest R365 row: ${latest ?? '(none)'}; today is ${todayIso}; lag = ${lagDays} day(s).`,
      lagDays > 1 ? 'Managers are not approving DSS daily, OR the Playwright scraper is failing.' : 'R365 is current.',
    ],
    recommendation: lagDays > 3
      ? 'Diagnose: check /api/admin/db-counts for days_pending_review, then check Playwright scraper logs. Until R365 catches up, "today" cash-layer answers will be stale.'
      : 'R365 timeliness acceptable.',
    affectsCash: true,
    affectsLabor: true,
  };
}

/** DQ-08 — Toast freshness — max businessDate at most 1 day behind */
async function dq08_toastFreshness(): Promise<DQResult> {
  const r = await query<{ d: any }>(`MATCH (o:ToastOrder) RETURN max(o.businessDate) AS d`);
  const bd = Number(r[0]?.d?.toNumber?.() ?? r[0]?.d ?? 0);
  const todayBd = Number(today().replaceAll('-', ''));
  const lagDays = Math.max(0, Math.round((Date.parse(today()) - Date.parse(bdToIso(bd))) / 86400000));
  const score = bd ? Math.max(0, 1 - lagDays / 3) : 0;
  return {
    id: 'DQ-08',
    name: 'Toast POS freshness',
    dimension: 'timeliness',
    status: statusFromScore(score),
    score,
    metrics: { latestBusinessDate: bd, todayBusinessDate: todayBd, lagDays },
    observations: [
      `Latest Toast businessDate: ${bd}; today: ${todayBd}; lag = ${lagDays} day(s).`,
    ],
    recommendation: lagDays > 1
      ? 'Toast ingest poller may be stalled — check logs for /api/admin/toast-poll cadence.'
      : 'Toast ingest is current — revenue answers can be trusted as of today.',
    affectsRevenue: true,
    affectsLabor: true,
  };
}

/** DQ-09 — Email freshness — max receivedAt within 24 hours */
async function dq09_emailFreshness(): Promise<DQResult> {
  const r = await query<{ d: any }>(`MATCH (e:Email) RETURN max(e.receivedAt) AS d`);
  const lastIso = r[0]?.d ? String(r[0].d) : null;
  const lagHours = lastIso ? Math.round((Date.now() - Date.parse(lastIso)) / 3600000) : 9999;
  const score = lastIso ? Math.max(0, 1 - lagHours / 48) : 0;
  return {
    id: 'DQ-09',
    name: 'Email pipeline freshness',
    dimension: 'timeliness',
    status: statusFromScore(score),
    score,
    metrics: { latestReceivedAt: lastIso ?? '(none)', lagHours },
    observations: [
      `Latest Email.receivedAt: ${lastIso ?? '(none)'}; lag ≈ ${lagHours} h.`,
      lagHours > 24 ? 'Either the inbox poller is broken, or all 6 inboxes have been silent for > 24h (suspicious in a 6-inbox business).' : 'Email pipeline is fresh.',
    ],
    recommendation: lagHours > 24
      ? 'Run /api/admin/refresh-inbox or check the Gmail/Outlook OAuth token health. DQ-15 covers per-account auth status.'
      : 'Email pipeline timeliness acceptable.',
    affectsEmail: true,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
//   CENTRALITY
// ═══════════════════════════════════════════════════════════════════════════

/** DQ-10 — Per-location netSales mean vs median: large divergence = outlier-driven (data error or holiday) */
async function dq10_netSalesCentrality(w: Awaited<ReturnType<typeof loadWindow>>): Promise<DQResult> {
  const byLoc = new Map<string, number[]>();
  for (const r of w.r365) {
    if (!byLoc.has(r.location)) byLoc.set(r.location, []);
    byLoc.get(r.location)!.push(r.netSales);
  }
  let healthy = 0, total = 0;
  const flagged: Array<{ location: string; mean: number; median: number; ratio: number }> = [];
  for (const [loc, values] of byLoc) {
    if (values.length < 5) continue;
    total += 1;
    const m = mean(values), md = median(values);
    if (md === 0) continue;
    const ratio = m / md;  // healthy: 0.85..1.15
    if (ratio >= 0.85 && ratio <= 1.15) healthy += 1;
    else flagged.push({ location: loc, mean: m, median: md, ratio });
  }
  const score = total > 0 ? healthy / total : 1;
  return {
    id: 'DQ-10',
    name: 'Per-location netSales mean/median centrality',
    dimension: 'centrality',
    status: statusFromScore(score),
    score,
    metrics: { locationsChecked: total, healthy, flagged: flagged.length },
    observations: [
      `${healthy}/${total} locations have mean ≈ median for daily netSales (within 15%).`,
      flagged.length
        ? `Flagged: ${flagged.slice(0, 5).map(f => `${f.location} mean=$${f.mean.toFixed(0)} median=$${f.median.toFixed(0)}`).join('; ')}`
        : 'All location distributions are well-centered.',
    ],
    recommendation: flagged.length
      ? 'Investigate flagged locations — extreme outlier days indicate data-entry errors OR genuine outlier events (holidays, closures). Cross-check with Toast.'
      : 'Revenue distributions are well-centered; central tendencies are reliable.',
    affectsRevenue: true,
  };
}

/** DQ-11 — Labor % distribution sanity (chain-wide mean within 15..40% range) */
async function dq11_laborPctCentrality(w: Awaited<ReturnType<typeof loadWindow>>): Promise<DQResult> {
  const byLoc = new Map<string, number[]>();
  for (const r of w.r365) {
    if (typeof r.laborPct !== 'number' || isNaN(r.laborPct) || r.laborPct === 0) continue;
    if (!byLoc.has(r.location)) byLoc.set(r.location, []);
    byLoc.get(r.location)!.push(r.laborPct);
  }
  let total = 0, withinBand = 0;
  const high: Array<{ location: string; mean: number }> = [];
  for (const [loc, values] of byLoc) {
    if (values.length < 3) continue;
    total += 1;
    const m = mean(values);
    if (m >= 15 && m <= 40) withinBand += 1;
    else if (m > 40) high.push({ location: loc, mean: m });
  }
  const score = total > 0 ? withinBand / total : 1;
  return {
    id: 'DQ-11',
    name: 'Labor % chain-wide centrality',
    dimension: 'centrality',
    status: statusFromScore(score),
    score,
    metrics: { locationsChecked: total, withinHealthyBand: withinBand, exceedingBand: total - withinBand },
    observations: [
      `${withinBand}/${total} locations have mean labor % in 15–40% band.`,
      high.length ? `Above 40%: ${high.slice(0, 5).map(h => `${h.location} ${h.mean.toFixed(1)}%`).join(', ')}` : '',
    ],
    recommendation: total - withinBand > 0
      ? 'Investigate locations outside 15–40% band — could be data error (R365 laborCost not tied to right netSales denominator) OR genuine staffing problem.'
      : 'Labor % distributions are healthy chain-wide.',
    affectsLabor: true,
  };
}

/** DQ-12 — overShort distribution skewness — heavy negative skew = systematic underreporting */
async function dq12_overshortDistribution(w: Awaited<ReturnType<typeof loadWindow>>): Promise<DQResult> {
  const values = w.r365
    .map(r => r.overShort ?? 0)
    .filter(v => Math.abs(v) > 0.001);
  if (values.length < 20) {
    return {
      id: 'DQ-12',
      name: 'OverShort distribution skew',
      dimension: 'centrality',
      status: 'pass',
      score: 1,
      metrics: { sampleSize: values.length },
      observations: ['Insufficient sample size to assess skew.'],
      recommendation: 'Re-evaluate after more rows accumulate.',
      affectsCash: true,
    };
  }
  const m = mean(values), sd = stdev(values);
  const skewness = sd > 0
    ? values.reduce((a, v) => a + ((v - m) / sd) ** 3, 0) / values.length
    : 0;
  // Score: |skew| < 0.5 → pass; 0.5..1.5 → warn; > 1.5 → fail
  const absSkew = Math.abs(skewness);
  const score = absSkew < 0.5 ? 1 : absSkew < 1.5 ? 0.6 : 0.2;
  return {
    id: 'DQ-12',
    name: 'OverShort distribution skew',
    dimension: 'centrality',
    status: statusFromScore(score),
    score,
    metrics: {
      sampleSize: values.length,
      mean: +m.toFixed(2),
      stdev: +sd.toFixed(2),
      skewness: +skewness.toFixed(3),
    },
    observations: [
      `n=${values.length}; mean=$${m.toFixed(2)}; σ=$${sd.toFixed(2)}; skewness=${skewness.toFixed(3)}.`,
      Math.abs(skewness) > 1
        ? `Heavy ${skewness < 0 ? 'negative' : 'positive'} skew indicates systematic ${skewness < 0 ? 'underreporting (paidouts not captured)' : 'overreporting'} bias, NOT random cash variance.`
        : 'OverShort distribution is reasonably symmetric — cash variance is plausibly random.',
    ],
    recommendation: Math.abs(skewness) > 1
      ? 'Treat overShort as a data-process signal, not a cash-loss signal. Investigate the upstream cash-handling SOP.'
      : 'Distribution shape is consistent with random cash variance.',
    affectsCash: true,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
//   COMPLETENESS
// ═══════════════════════════════════════════════════════════════════════════

/** DQ-13 — R365 field-level completeness (paidoutTotal, totalDeposit, status=Approved) */
async function dq13_r365FieldCompleteness(w: Awaited<ReturnType<typeof loadWindow>>): Promise<DQResult> {
  const total = w.r365.length || 1;
  const paidoutFilled = w.r365.filter(r => r.paidoutTotal != null).length;
  const depositFilled = w.r365.filter(r => (r.totalDeposit ?? 0) > 0).length;
  const approved      = w.r365.filter(r => r.status === 'Approved').length;
  const completeness  = (paidoutFilled + depositFilled + approved) / (3 * total);
  return {
    id: 'DQ-13',
    name: 'R365 cash-layer field completeness',
    dimension: 'completeness',
    status: statusFromScore(completeness),
    score: completeness,
    metrics: {
      totalRows: total,
      paidoutFilledPct: +(paidoutFilled/total).toFixed(3),
      depositFilledPct: +(depositFilled/total).toFixed(3),
      approvedPct:      +(approved/total).toFixed(3),
    },
    observations: [
      `paidoutTotal filled: ${paidoutFilled}/${total} (${(paidoutFilled/total*100).toFixed(1)}%).`,
      `totalDeposit > 0:    ${depositFilled}/${total} (${(depositFilled/total*100).toFixed(1)}%).`,
      `status=Approved:     ${approved}/${total} (${(approved/total*100).toFixed(1)}%).`,
    ],
    recommendation: completeness < 0.7
      ? 'Cash-layer fields are systematically unfilled. The agent must NOT interpret overShort as cash signal — it is a data-entry signal. Train managers on DSS form discipline.'
      : 'Cash-layer fields are well-filled; overShort can be interpreted as cash signal where the row is coherent.',
    affectsCash: true,
  };
}

/** DQ-14 — Calendar gaps: every (location, date) in window should have an R365 row */
async function dq14_calendarCompleteness(w: Awaited<ReturnType<typeof loadWindow>>): Promise<DQResult> {
  const locs = Object.keys(RESTAURANTS);
  // Build expected (location, date) set for windowDays back
  const startMs = Date.parse(w.dateFrom);
  const endMs   = Date.parse(w.dateTo);
  const expected = new Set<string>();
  for (let ms = startMs; ms <= endMs; ms += 86400000) {
    const iso = new Date(ms).toISOString().slice(0, 10);
    for (const loc of locs) expected.add(`${loc}|${iso}`);
  }
  const present = new Set(w.r365.map(r => `${r.location}|${r.date}`));
  let missing = 0;
  for (const k of expected) if (!present.has(k)) missing += 1;
  const score = expected.size > 0 ? 1 - missing / expected.size : 1;
  return {
    id: 'DQ-14',
    name: 'R365 calendar completeness (no missing days)',
    dimension: 'completeness',
    status: statusFromScore(score),
    score,
    metrics: {
      expectedLocationDays: expected.size,
      presentLocationDays:  present.size,
      missingLocationDays:  missing,
    },
    observations: [
      `Expected ${expected.size} (location, date) pairs across ${locs.length} locations × ${Math.round((endMs - startMs) / 86400000) + 1} days; ${missing} pairs missing from r365_rows.`,
      missing > 0 ? 'Each missing pair represents an unfiled DSS row OR a scraper gap.' : 'Calendar is complete.',
    ],
    recommendation: missing > expected.size * 0.05
      ? 'Diagnose the gap distribution (location-skewed = ops issue; date-skewed = scraper issue) and fill from the R365 portal.'
      : 'Calendar coverage is acceptable.',
    affectsCash: true,
    affectsLabor: true,
  };
}

/** DQ-15 — Email account health: oauth tokens valid + 100% embedding coverage */
async function dq15_emailAccountHealth(): Promise<DQResult> {
  const db = await getDb();
  const accounts = await db.collection('emailAccounts').find({}).toArray();
  const reauth = accounts.filter(a => a.needsReauth).length;
  const totalAccts = accounts.length;
  const totalEmails = await db.collection('emails').countDocuments();
  const embed = await query<{ c: any }>(`MATCH (e:Email) WHERE e.embedding IS NOT NULL RETURN count(e) AS c`);
  const embedded = Number(embed[0]?.c?.toNumber?.() ?? 0);
  const authScore  = totalAccts > 0 ? (totalAccts - reauth) / totalAccts : 1;
  const embedScore = totalEmails > 0 ? embedded / totalEmails : 1;
  const score = Math.min(authScore, embedScore);
  const failingAccounts = accounts.filter(a => a.needsReauth).map(a => a.label || a.address || '?');
  return {
    id: 'DQ-15',
    name: 'Email account auth + embedding health',
    dimension: 'completeness',
    status: statusFromScore(score),
    score,
    metrics: {
      totalAccounts: totalAccts,
      authorisedAccounts: totalAccts - reauth,
      reauthRequired: reauth,
      authScore:  +authScore.toFixed(3),
      totalEmails,
      embeddedEmails: embedded,
      embedCoverage: +embedScore.toFixed(3),
    },
    observations: [
      `${totalAccts - reauth}/${totalAccts} accounts have valid OAuth (failing: ${failingAccounts.join(', ') || 'none'}).`,
      `${embedded}/${totalEmails} emails embedded (${(embedScore*100).toFixed(1)}%).`,
    ],
    recommendation: reauth > 0
      ? `Re-trigger OAuth consent for: ${failingAccounts.join(', ')}. Until fixed, the email agent is blind to those mailboxes.`
      : 'Email pipeline is fully authorised and indexed.',
    affectsEmail: true,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
//   Orchestrator
// ═══════════════════════════════════════════════════════════════════════════

export async function runDataQualitySuite(windowDays = 30): Promise<DQReport> {
  const w = await loadWindow(windowDays);
  const tests = [
    dq01_toastR365SalesMatch(w),
    dq02_dssCashEquationBalance(w),
    dq03_chainwideOvershortDirection(w),
    dq04_r365FieldValidity(w),
    dq05_toastOrderValidity(),
    dq06_emailUidUniqueness(),
    dq07_r365Freshness(w),
    dq08_toastFreshness(),
    dq09_emailFreshness(),
    dq10_netSalesCentrality(w),
    dq11_laborPctCentrality(w),
    dq12_overshortDistribution(w),
    dq13_r365FieldCompleteness(w),
    dq14_calendarCompleteness(w),
    dq15_emailAccountHealth(),
  ];
  const results = await Promise.all(tests);

  // ── Aggregate ────────────────────────────────────────────────────────────
  const counts = { pass: 0, warn: 0, fail: 0 };
  for (const r of results) counts[r.status] += 1;

  const dims: DQDimension[] = ['coherence', 'validity', 'timeliness', 'centrality', 'completeness'];
  const byDimension = Object.fromEntries(dims.map(d => {
    const subset = results.filter(r => r.dimension === d);
    const passes = subset.filter(r => r.status === 'pass').length;
    return [d, {
      tests:    subset.length,
      passRate: subset.length ? +(passes / subset.length).toFixed(3) : 1,
      avgScore: subset.length ? +(subset.reduce((a, r) => a + r.score, 0) / subset.length).toFixed(3) : 1,
    }];
  })) as DQReport['summary']['byDimension'];

  const overallScore = +(results.reduce((a, r) => a + r.score, 0) / results.length).toFixed(3);

  // ── Headline (one paragraph the agents quote) ────────────────────────────
  const failing = results.filter(r => r.status === 'fail').map(r => `${r.id} ${r.name}`);
  const warning = results.filter(r => r.status === 'warn').map(r => r.id);
  const headline =
    `Data Quality Score: ${(overallScore * 100).toFixed(0)}/100. ` +
    `${counts.pass} pass / ${counts.warn} warn / ${counts.fail} fail across 15 tests. ` +
    (failing.length
      ? `FAILING: ${failing.slice(0, 5).join('; ')}${failing.length > 5 ? '…' : ''}. `
      : '') +
    (warning.length ? `Warnings: ${warning.join(', ')}. ` : '') +
    `Worst dimension: ${dims.reduce((w, d) => byDimension[d].avgScore < byDimension[w].avgScore ? d : w, dims[0])}. ` +
    `Use this report to qualify any answer dependent on the affected source.`;

  return {
    runAt:      new Date().toISOString(),
    windowDays,
    results,
    summary:    { ...counts, overallScore, byDimension },
    headline,
  };
}
