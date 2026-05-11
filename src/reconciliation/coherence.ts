// Data-coherence verification — answers "is the underlying DSS data clean
// enough to trust the over/short signal?" BEFORE the agent reaches for
// "theft" or "systematic cash failure". Many overShort anomalies — and
// chain-wide negative aggregates in particular — are data-entry artifacts:
//   • DSS rows still in "In Progress" (manager hasn't filed)
//   • totalDeposit blank or zero (cash side never entered)
//   • Toast revenue ≠ R365 netSales (sales side dirty)
//   • Chain-wide direction = systematic measurement bias, not theft
// Travis's project memory specifically calls out Islamorada: chronic
// incoherent-DSS backlog. Calling that location "probable theft" without
// running the gates below is the wrong answer.
//
// ── Alignment with src/agents/data_rules.ts (DATA_RULEBOOK) ─────────────
// Every flag this tool returns maps to a rulebook violation:
//   • not_approved / no_deposit / no_paidout → Rule C1 (unproven corpus —
//     row hasn't been validated by the manager AND the system; can't be
//     interpreted as cash signal yet)
//   • toast_mismatch                          → Rule A1 (Toast is source of
//     truth; the row's R365 netSales is suspect, not Toast's)
//   • overshort_extreme + chainwide_systematic_negative → Rule E1 (chain-wide
//     same-direction is measurement bias, not 15 simultaneous theft rings)
//   • interpretation field (Islamorada special-case)    → Rule A2 (drawer-
//     count noise on Islamorada is structurally separate from cash flow)
// The interpretation string the tool returns is INTENDED to be quoted by
// the agent — it's the rulebook applied to that specific scope.

import { getR365RowsInRange } from '../r365/store.js';
import { getDailyRevenue } from '../toast/schema.js';
import { dateToBusinessDate, todayBusinessDate } from '../toast/ingest.js';

export type CoherenceFlag =
  | 'not_approved'      // R365 status ≠ "Approved"
  | 'no_deposit'        // totalDeposit blank or zero
  | 'no_paidout'        // paidoutTotal field empty (separate from "0 paid out")
  | 'toast_missing'     // No Toast revenue for this (location, date) — pre-Toast era or ingest gap
  | 'toast_mismatch'    // Toast revenue vs R365 netSales delta > 1% AND > $10
  | 'overshort_extreme'; // |overShort| > 5% of net sales — likely data, not cash

export interface CoherenceRow {
  location:       string;
  date:           string;     // YYYY-MM-DD
  status:         string;     // R365 row status
  netSales:       number;
  paidoutTotal:   number;
  totalDeposit:   number;
  overShort:      number;
  toastRevenue:   number | null;
  toastDelta:     number | null;
  toastDeltaPct:  number | null;
  flags:          CoherenceFlag[];
  coherent:       boolean;    // no flags raised → safe to interpret overShort as cash signal
}

export interface CoherenceSummary {
  totalRows:           number;
  approvedRows:        number;
  withDeposit:         number;
  toastMatched:        number;
  coherentRows:        number;
  coherenceRate:       number; // 0..1
  chainwideOverShort:  number; // sum across rows in scope
  chainwidePattern:    'systematic_negative' | 'systematic_positive' | 'mixed' | 'isolated';
  locationsNegative:   number;
  locationsPositive:   number;
  interpretation:      string; // one-liner the agent should QUOTE before interpreting overShort
}

export interface CoherenceResult {
  dateRange:   { from: string; to: string };
  rows:        CoherenceRow[];
  summary:     CoherenceSummary;
  byLocation:  Array<{
    location:        string;
    rowCount:        number;
    coherentRows:    number;
    coherenceRate:   number;
    overShort:       number;
    netSales:        number;
    overShortPct:    number;     // |overShort| / netSales × 100
    flags:           Record<CoherenceFlag, number>;
  }>;
  fetchedAt:   string;
}

/** Convert Neo4j businessDate integer 20260414 → "2026-04-14" */
function bdToIso(bd: number): string {
  const s = String(bd);
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

/**
 * Score per-row coherence + chain-wide pattern. Treat absent Toast as
 * `toast_missing` (a flag, not coherent), since the sales side can't be
 * verified without it — but don't fail the row entirely if the only flag
 * is `toast_missing` and Toast just doesn't go back that far. The summary
 * `interpretation` field is the headline message the agent should quote
 * verbatim instead of inventing its own conclusion.
 */
export async function checkDataCoherence(opts: {
  location?: string;
  dateFrom:  string;     // YYYY-MM-DD inclusive
  dateTo:    string;     // YYYY-MM-DD inclusive
}): Promise<CoherenceResult> {
  const { location, dateFrom, dateTo } = opts;

  const [r365Rows, toastRows] = await Promise.all([
    getR365RowsInRange(dateFrom, dateTo).catch(() => []),
    (async () => {
      const start = Number(dateFrom.replaceAll('-', ''));
      const end   = Number(dateTo.replaceAll('-', ''));
      return getDailyRevenue(start, end).catch(() => []);
    })(),
  ]);

  // Filter R365 rows by location if requested
  const r365Filtered = location
    ? r365Rows.filter(r => r.location === location)
    : r365Rows;

  // Toast lookup: { "location|YYYY-MM-DD" → revenue }
  const toastMap = new Map<string, number>();
  for (const row of toastRows as any[]) {
    const date = bdToIso(Number(row.date));
    if (date < dateFrom || date > dateTo) continue;
    const key = `${row.location}|${date}`;
    toastMap.set(key, (toastMap.get(key) || 0) + Number(row.revenue || 0));
  }

  // ── Per-row scoring ────────────────────────────────────────────────────
  const rows: CoherenceRow[] = r365Filtered.map(r => {
    const flags: CoherenceFlag[] = [];

    if (r.status !== 'Approved') flags.push('not_approved');

    if (r.totalDeposit == null || r.totalDeposit === 0) flags.push('no_deposit');

    // paidoutTotal of 0 is fine (no cash paidouts that day); only flag if
    // the field is missing entirely — that means the DSS schema field
    // wasn't filled, which is a data-quality signal, not a "no paidouts" one.
    if (r.paidoutTotal === undefined || r.paidoutTotal === null) flags.push('no_paidout');

    const toastRevenue = toastMap.get(`${r.location}|${r.date}`) ?? null;
    let toastDelta: number | null = null;
    let toastDeltaPct: number | null = null;

    if (toastRevenue == null) {
      flags.push('toast_missing');
    } else {
      toastDelta = toastRevenue - r.netSales;
      const denom = Math.max(Math.abs(toastRevenue), Math.abs(r.netSales), 1);
      toastDeltaPct = (Math.abs(toastDelta) / denom) * 100;
      if (Math.abs(toastDelta) > 10 && toastDeltaPct > 1) flags.push('toast_mismatch');
    }

    if (r.netSales > 0 && Math.abs(r.overShort) / r.netSales > 0.05) {
      flags.push('overshort_extreme');
    }

    // A row is "coherent" if it's Approved, has a deposit, and either matches
    // Toast or Toast simply isn't available for that date. toast_missing
    // alone (older dates) does not mark the row incoherent.
    const blockingFlags = flags.filter(f => f !== 'toast_missing');
    const coherent = blockingFlags.length === 0;

    return {
      location:      r.location,
      date:          r.date,
      status:        r.status,
      netSales:      r.netSales,
      paidoutTotal:  r.paidoutTotal ?? 0,
      totalDeposit:  r.totalDeposit ?? 0,
      overShort:     r.overShort ?? 0,
      toastRevenue,
      toastDelta,
      toastDeltaPct,
      flags,
      coherent,
    };
  });

  // ── Per-location aggregation ───────────────────────────────────────────
  const byLocMap = new Map<string, {
    location: string; rowCount: number; coherentRows: number;
    overShort: number; netSales: number; flags: Record<CoherenceFlag, number>;
  }>();
  const emptyFlagBag = (): Record<CoherenceFlag, number> => ({
    not_approved:       0, no_deposit:       0, no_paidout:        0,
    toast_missing:      0, toast_mismatch:   0, overshort_extreme: 0,
  });
  for (const r of rows) {
    let agg = byLocMap.get(r.location);
    if (!agg) {
      agg = { location: r.location, rowCount: 0, coherentRows: 0, overShort: 0, netSales: 0, flags: emptyFlagBag() };
      byLocMap.set(r.location, agg);
    }
    agg.rowCount     += 1;
    agg.coherentRows += r.coherent ? 1 : 0;
    agg.overShort    += r.overShort;
    agg.netSales     += r.netSales;
    for (const f of r.flags) agg.flags[f] += 1;
  }
  const byLocation = [...byLocMap.values()].map(a => ({
    ...a,
    coherenceRate: a.rowCount > 0 ? a.coherentRows / a.rowCount : 1,
    overShortPct:  a.netSales > 0 ? Math.abs(a.overShort) / a.netSales * 100 : 0,
  })).sort((a, b) => a.coherenceRate - b.coherenceRate); // worst first

  // ── Chain-wide pattern ─────────────────────────────────────────────────
  // The single most important signal: when over/short is consistently
  // negative (or positive) across MANY locations, that's not 15 thieves —
  // it's a measurement / data-entry pattern. Theft is local. Bad data is
  // systemic. Threshold: ≥75% of locations showing the same direction with
  // material magnitude (|overShort| > 0.1% of netSales for that location).
  let locationsNegative = 0;
  let locationsPositive = 0;
  for (const loc of byLocation) {
    const matMaterial = loc.netSales > 0 && Math.abs(loc.overShort) / loc.netSales > 0.001;
    if (!matMaterial) continue;
    if (loc.overShort < 0) locationsNegative += 1;
    else                   locationsPositive += 1;
  }
  const distinctLocs = byLocation.length;
  let chainwidePattern: CoherenceSummary['chainwidePattern'];
  if (distinctLocs <= 1) {
    chainwidePattern = 'isolated';
  } else if (locationsNegative / distinctLocs >= 0.75) {
    chainwidePattern = 'systematic_negative';
  } else if (locationsPositive / distinctLocs >= 0.75) {
    chainwidePattern = 'systematic_positive';
  } else {
    chainwidePattern = 'mixed';
  }

  const totalRows    = rows.length;
  const approvedRows = rows.filter(r => r.status === 'Approved').length;
  const withDeposit  = rows.filter(r => (r.totalDeposit ?? 0) > 0).length;
  const toastMatched = rows.filter(r => r.toastRevenue != null && !r.flags.includes('toast_mismatch')).length;
  const coherentRows = rows.filter(r => r.coherent).length;

  // Interpretation message: the headline the agent should quote. Strong,
  // direct guidance so the LLM doesn't reinterpret.
  const interpretation = buildInterpretation({
    chainwidePattern,
    distinctLocs,
    location,
    coherentRows,
    totalRows,
    approvedRows,
    withDeposit,
  });

  const chainwideOverShort = rows.reduce((s, r) => s + r.overShort, 0);

  return {
    dateRange:  { from: dateFrom, to: dateTo },
    rows,
    summary: {
      totalRows,
      approvedRows,
      withDeposit,
      toastMatched,
      coherentRows,
      coherenceRate:      totalRows > 0 ? coherentRows / totalRows : 1,
      chainwideOverShort,
      chainwidePattern,
      locationsNegative,
      locationsPositive,
      interpretation,
    },
    byLocation,
    fetchedAt:  new Date().toISOString(),
  };
}

function buildInterpretation(args: {
  chainwidePattern: CoherenceSummary['chainwidePattern'];
  distinctLocs:     number;
  location:         string | undefined;
  coherentRows:     number;
  totalRows:        number;
  approvedRows:     number;
  withDeposit:      number;
}): string {
  const { chainwidePattern, distinctLocs, location, coherentRows, totalRows, approvedRows, withDeposit } = args;
  const coherencePct = totalRows > 0 ? Math.round(coherentRows / totalRows * 100) : 100;

  // Single-location read — frame around that location's data quality.
  if (location) {
    if (location.toLowerCase().includes('islamorada')) {
      // Islamorada has a documented chronic incoherent-DSS backlog. The
      // project memory explicitly tells the agent NOT to call this location
      // "theft" without a per-day Toast vs R365 verification first.
      return `ISLAMORADA: ${coherentRows}/${totalRows} rows pass coherence (${coherencePct}%). Islamorada has a documented chronic incoherent-DSS backlog — overShort signal here is overwhelmingly a DATA-ENTRY issue (paidouts not captured, deposits not entered, rows held in "In Progress"), not theft. Do NOT escalate to "probable theft" without a per-day Toast↔R365 net-sales match AND confirmation that totalDeposit is filled and approved. Frame the answer as a data-quality / process problem.`;
    }
    if (coherencePct < 70) {
      return `${location}: only ${coherencePct}% of DSS rows are coherent (${coherentRows}/${totalRows}). With ${approvedRows} approved and ${withDeposit} with deposits filled, the cash signal is unreliable — investigate the data-entry process before escalating to theft. Ask: are managers approving daily? Is totalDeposit being entered? Are paidouts being captured?`;
    }
    return `${location}: ${coherencePct}% of DSS rows are coherent. The overShort signal is reasonably trustworthy here.`;
  }

  // Chain-wide read — the systematic pattern is the headline.
  if (chainwidePattern === 'systematic_negative') {
    return `CHAIN-WIDE SYSTEMATIC NEGATIVE PATTERN across ${distinctLocs} locations. This is NOT theft — 15 simultaneous theft rings don't happen. A negative direction at most/all locations is a MEASUREMENT artifact: paidouts not fully captured at the register, deposit timing (cash counted next morning), or a chain-wide DSS workflow change. Frame the answer as "data hygiene / process issue", investigate the upstream cash-handling SOP and the DSS entry workflow, and DO NOT call this theft.`;
  }
  if (chainwidePattern === 'systematic_positive') {
    return `Chain-wide systematic POSITIVE overShort across ${distinctLocs} locations — likely a paidout-recording gap (real paidouts not entered, so deposit looks "high"). Process issue, not a finding.`;
  }
  if (chainwidePattern === 'mixed') {
    return `OverShort is mixed across ${distinctLocs} locations (some positive, some negative). Coherence rate ${coherencePct}%. This is the only pattern where individual outliers may genuinely warrant cash-handling investigation — but only AFTER confirming the outlier's DSS rows are themselves coherent. Filter to the worst-coherence locations and verify their Toast↔R365 sales match before escalating.`;
  }
  return `Single-location scope, ${coherencePct}% coherent.`;
}
