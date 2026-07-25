// Deterministic business statistics and projection.
//
// EVERY NUMBER IN HERE IS COMPUTED, NOT GENERATED. No model call, no network, no
// clock. That is the whole point: a prescriptive answer is only trustworthy if
// the arithmetic underneath it is inspectable and reproducible, so the LEARN and
// PROJECT stages of the business graph are pure functions over the rows the tool
// layer already returned.
//
// The hard rule this module encodes: A PROJECTION IS NEVER AN ACTUAL. Projected
// figures carry their method, their assumptions and a range — never a bare point
// estimate — and the graph is required to label them as projections. Refusing to
// project is a valid outcome and happens on too little data rather than
// extrapolating from three points.

export interface SummaryStats {
  n: number;
  total: number;
  mean: number;
  median: number;
  stdev: number;
  /** Coefficient of variation: stdev/mean. The scale-free volatility measure. */
  cv: number;
  min: number;
  max: number;
}

export function summaryStats(values: number[]): SummaryStats {
  const v = values.filter(Number.isFinite);
  const n = v.length;
  if (!n) return { n: 0, total: 0, mean: 0, median: 0, stdev: 0, cv: 0, min: 0, max: 0 };
  const total = v.reduce((s, x) => s + x, 0);
  const mean = total / n;
  const sorted = [...v].sort((a, b) => a - b);
  const median = n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  // Sample stdev (n-1) — these are observations, not a whole population.
  const variance = n > 1 ? v.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1) : 0;
  const stdev = Math.sqrt(variance);
  return {
    n, total, mean, median, stdev,
    cv: mean !== 0 ? stdev / Math.abs(mean) : 0,
    min: sorted[0], max: sorted[n - 1],
  };
}

export interface Trend {
  /** Change in value per step (per day for a daily series). */
  slope: number;
  intercept: number;
  /** 0..1 — how much of the variance the straight line explains. */
  r2: number;
  /** slope as a % of the mean, per step. Comparable across metrics. */
  slopePctOfMean: number;
  direction: 'rising' | 'falling' | 'flat';
}

/** Ordinary least squares against the index (0..n-1). */
export function leastSquares(values: number[]): Trend {
  const v = values.filter(Number.isFinite);
  const n = v.length;
  if (n < 2) return { slope: 0, intercept: n ? v[0] : 0, r2: 0, slopePctOfMean: 0, direction: 'flat' };
  const meanX = (n - 1) / 2;
  const meanY = v.reduce((s, y) => s + y, 0) / n;
  let sxy = 0, sxx = 0;
  for (let i = 0; i < n; i++) { sxy += (i - meanX) * (v[i] - meanY); sxx += (i - meanX) ** 2; }
  const slope = sxx === 0 ? 0 : sxy / sxx;
  const intercept = meanY - slope * meanX;
  let ssRes = 0, ssTot = 0;
  for (let i = 0; i < n; i++) {
    ssRes += (v[i] - (intercept + slope * i)) ** 2;
    ssTot += (v[i] - meanY) ** 2;
  }
  const r2 = ssTot === 0 ? 0 : Math.max(0, 1 - ssRes / ssTot);
  const slopePctOfMean = meanY !== 0 ? (slope / Math.abs(meanY)) * 100 : 0;
  // "Flat" is a judgement about materiality, not about slope !== 0: a slope
  // under a tenth of a percent of the mean per step is noise on this data.
  const direction = Math.abs(slopePctOfMean) < 0.1 ? 'flat' : slope > 0 ? 'rising' : 'falling';
  return { slope, intercept, r2, slopePctOfMean, direction };
}

/** Percentage change from the first observation to the last. */
export function growthRate(values: number[]): number {
  const v = values.filter(Number.isFinite);
  if (v.length < 2 || v[0] === 0) return 0;
  return ((v[v.length - 1] - v[0]) / Math.abs(v[0])) * 100;
}

export interface Concentration {
  /** Herfindahl-Hirschman index over shares, 0..1. 1 = one entity holds it all. */
  hhi: number;
  topShare: number;
  top3Share: number;
  /** How many entities it takes to reach half the total. */
  entitiesToHalf: number;
}

export function concentration(values: number[]): Concentration {
  const v = values.filter(Number.isFinite).filter(x => x > 0).sort((a, b) => b - a);
  const total = v.reduce((s, x) => s + x, 0);
  if (!v.length || total <= 0) return { hhi: 0, topShare: 0, top3Share: 0, entitiesToHalf: 0 };
  const shares = v.map(x => x / total);
  let cum = 0, entitiesToHalf = 0;
  for (const s of shares) { cum += s; entitiesToHalf++; if (cum >= 0.5) break; }
  return {
    hhi: shares.reduce((s, x) => s + x * x, 0),
    topShare: shares[0] * 100,
    top3Share: shares.slice(0, 3).reduce((s, x) => s + x, 0) * 100,
    entitiesToHalf,
  };
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/** Parse the YYYYMMDD int / "YYYY-MM-DD" forms the warehouse returns. */
export function parseBusinessDate(raw: unknown): Date | null {
  const s = String(raw ?? '').replace(/-/g, '');
  if (!/^\d{8}$/.test(s)) return null;
  const y = Number(s.slice(0, 4)), m = Number(s.slice(4, 6)), d = Number(s.slice(6, 8));
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return Number.isNaN(dt.getTime()) ? null : dt;
}

export interface WeekdayProfile {
  weekday: string;
  n: number;
  mean: number;
  /** mean for this weekday / overall mean. 1.2 = 20% above an average day. */
  index: number;
}

/**
 * Mean per weekday and its index against the overall mean. Needs at least two
 * observations of a weekday before it reports one, or a single Saturday becomes
 * "Saturdays are up 40%".
 */
export function weekdaySeasonality(dates: unknown[], values: number[]): WeekdayProfile[] {
  const buckets = new Map<number, number[]>();
  for (let i = 0; i < Math.min(dates.length, values.length); i++) {
    const d = parseBusinessDate(dates[i]);
    if (!d || !Number.isFinite(values[i])) continue;
    const k = d.getUTCDay();
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k)!.push(values[i]);
  }
  const all = [...buckets.values()].flat();
  if (!all.length) return [];
  const overall = all.reduce((s, x) => s + x, 0) / all.length;
  return [...buckets.entries()]
    .filter(([, vals]) => vals.length >= 2)
    .map(([k, vals]) => {
      const mean = vals.reduce((s, x) => s + x, 0) / vals.length;
      return { weekday: WEEKDAYS[k], n: vals.length, mean, index: overall !== 0 ? mean / overall : 1 };
    })
    .sort((a, b) => b.index - a.index);
}

export interface Outlier { label: string; value: number; z: number; direction: 'high' | 'low' }

/** Points more than `threshold` sample stdevs from the mean. */
export function outliers(labels: string[], values: number[], threshold = 2): Outlier[] {
  const { mean, stdev } = summaryStats(values);
  if (stdev === 0) return [];
  const out: Outlier[] = [];
  for (let i = 0; i < Math.min(labels.length, values.length); i++) {
    const z = (values[i] - mean) / stdev;
    if (Math.abs(z) >= threshold) out.push({ label: labels[i], value: values[i], z, direction: z > 0 ? 'high' : 'low' });
  }
  return out.sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
}

// ─── projection ───────────────────────────────────────────────────────────────

export type ProjectionMethod = 'run_rate' | 'least_squares' | 'weekday_seasonal';

export interface ProjectionPoint { label: string; low: number; mid: number; high: number }

export interface Projection {
  ok: true;
  method: ProjectionMethod;
  /** Plain-language statement of what the method assumes. Always shown. */
  assumptions: string[];
  horizon: number;
  points: ProjectionPoint[];
  /** Sum of the mid path, with the range carried through. */
  totalLow: number;
  totalMid: number;
  totalHigh: number;
  confidence: 'low' | 'medium' | 'high';
  confidenceReason: string;
  observations: number;
}

export interface ProjectionRefusal { ok: false; reason: string; observations: number }

/** Minimum observations before any projection is offered at all. */
export const MIN_OBSERVATIONS = 5;
/** Observations needed before weekday seasonality is trustworthy (2 per weekday). */
export const MIN_SEASONAL_OBSERVATIONS = 14;

/**
 * Choose a method honestly from the shape of the data rather than always
 * reaching for the most sophisticated one.
 */
export function chooseMethod(values: number[], dates: unknown[]): ProjectionMethod {
  // Seasonality needs a parseable LAST date to advance the calendar from. Without
  // it every projected day would reuse one weekday index and the forecast would
  // silently go flat, so the trend is the honest fallback.
  const lastParseable = parseBusinessDate(dates[Math.min(values.length, dates.length) - 1]);
  if (values.length >= MIN_SEASONAL_OBSERVATIONS && lastParseable) {
    return 'weekday_seasonal';
  }
  const { r2 } = leastSquares(values);
  return r2 >= 0.5 ? 'least_squares' : 'run_rate';
}

/**
 * Project forward. Returns a REFUSAL rather than a guess when the series is too
 * short — extrapolating a quarter from three days is how forecasts become
 * fiction. The band is the residual standard deviation of the chosen model,
 * widened with the horizon, so it grows as the forecast reaches further out.
 */
export function project(
  labels: string[], values: number[], dates: unknown[], horizon: number,
): Projection | ProjectionRefusal {
  const v = values.filter(Number.isFinite);
  const n = v.length;
  if (n < MIN_OBSERVATIONS) {
    return { ok: false, observations: n, reason: `only ${n} observation${n === 1 ? '' : 's'} — I need at least ${MIN_OBSERVATIONS} before projecting anything` };
  }
  if (horizon < 1) return { ok: false, observations: n, reason: 'horizon must be at least one period' };

  const method = chooseMethod(v, dates);
  const trend = leastSquares(v);
  const stats = summaryStats(v);
  const assumptions: string[] = [];
  let fit: (i: number) => number;

  if (method === 'least_squares') {
    fit = (i) => trend.intercept + trend.slope * i;
    assumptions.push(`the straight-line trend of the last ${n} periods continues (R²=${trend.r2.toFixed(2)})`);
  } else if (method === 'weekday_seasonal') {
    const profile = weekdaySeasonality(dates, v);
    const byWeekday = new Map(profile.map(p => [p.weekday, p.index]));
    const base = (i: number) => trend.intercept + trend.slope * i;
    const lastDate = parseBusinessDate(dates[n - 1]);
    // Future indices must ADVANCE the calendar. Clamping them to the last
    // historical date made every projected day reuse one weekday's index, which
    // collapsed a seasonal forecast into a flat line — visible instantly on a
    // chart where the actuals have a strong weekly sawtooth.
    fit = (i) => {
      let idx = 1;
      if (i < n) {
        const d = parseBusinessDate(dates[i]);
        if (d) idx = byWeekday.get(WEEKDAYS[d.getUTCDay()]) ?? 1;
      } else if (lastDate) {
        const future = new Date(lastDate.getTime());
        future.setUTCDate(future.getUTCDate() + (i - (n - 1)));
        idx = byWeekday.get(WEEKDAYS[future.getUTCDay()]) ?? 1;
      }
      return base(i) * idx;
    };
    assumptions.push(
      `the trend of the last ${n} periods continues`,
      `each weekday keeps its historical index (${profile.slice(0, 2).map(p => `${p.weekday} ${p.index.toFixed(2)}x`).join(', ')})`,
    );
  } else {
    const recent = v.slice(-Math.min(7, n));
    const runRate = recent.reduce((s, x) => s + x, 0) / recent.length;
    fit = () => runRate;
    assumptions.push(`the recent average of ${recent.length} periods holds flat (the trend was too weak to extrapolate, R²=${trend.r2.toFixed(2)})`);
  }

  // Residual spread of the chosen model on the data we have.
  let ssRes = 0;
  for (let i = 0; i < n; i++) ssRes += (v[i] - fit(i)) ** 2;
  const residSd = Math.sqrt(ssRes / Math.max(1, n - 1));

  const lastObserved = parseBusinessDate(dates[n - 1]);
  const futureLabel = (h: number): string => {
    if (!lastObserved) return `+${h}`;
    const d = new Date(lastObserved.getTime());
    d.setUTCDate(d.getUTCDate() + h);
    const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    return `${months[d.getUTCMonth()]} ${d.getUTCDate()}`;
  };

  const points: ProjectionPoint[] = [];
  for (let h = 1; h <= horizon; h++) {
    const i = n - 1 + h;
    const mid = fit(i);
    // The band on a SINGLE future period is the residual spread, mildly inflated
    // for extrapolating beyond the fitted range — sqrt(1 + h/n), the textbook
    // prediction-interval term, which reaches only sqrt(2) at h = n.
    //
    // It is NOT sqrt(h). Growing each individual day's interval with sqrt(h)
    // says day 30's one-day estimate is five times less certain than day 1's,
    // which is false for a model with stationary residuals — and on live data it
    // drew a band spanning nearly the whole chart. sqrt(h) growth belongs to the
    // CUMULATIVE total, and that is exactly where the quadrature sum below puts
    // it: summing n constant variances gives a total band proportional to sqrt(n).
    const band = residSd * 1.96 * Math.sqrt(1 + h / n);
    points.push({
      label: futureLabel(h),
      low: Math.max(0, mid - band),
      mid: Math.max(0, mid),
      high: Math.max(0, mid + band),
    });
  }

  // Confidence is a function of how much data we have and how noisy it is.
  let confidence: 'low' | 'medium' | 'high' = 'low';
  let confidenceReason: string;
  if (n >= MIN_SEASONAL_OBSERVATIONS && stats.cv < 0.25) {
    confidence = 'high';
    confidenceReason = `${n} periods, low volatility (CV ${stats.cv.toFixed(2)})`;
  } else if (n >= 10 && stats.cv < 0.5) {
    confidence = 'medium';
    confidenceReason = `${n} periods, moderate volatility (CV ${stats.cv.toFixed(2)})`;
  } else {
    confidenceReason = `only ${n} periods${stats.cv >= 0.5 ? ` and high volatility (CV ${stats.cv.toFixed(2)})` : ''}`;
  }
  if (horizon > n) {
    confidence = 'low';
    confidenceReason += `; the horizon (${horizon}) exceeds the history (${n})`;
  }

  // The band on a TOTAL is not the sum of the per-period bands. Summing them
  // assumes every period's error moves in the same direction at once — the
  // worst case, and on live data it produced a plus-or-minus 48% range that no
  // operator would act on. Independent per-period errors add in quadrature, so
  // the total band is sqrt(sum of squares), which is the honest figure and
  // roughly five times tighter over a 30-day horizon.
  const totalMid = points.reduce((s, p) => s + p.mid, 0);
  const totalVariance = points.reduce((s, p) => {
    const halfBand = (p.high - p.low) / 2;
    return s + halfBand * halfBand;
  }, 0);
  const totalBand = Math.sqrt(totalVariance);

  return {
    ok: true, method, assumptions, horizon, points,
    totalLow: Math.max(0, totalMid - totalBand),
    totalMid,
    totalHigh: totalMid + totalBand,
    confidence, confidenceReason, observations: n,
  };
}

/** Periods until a cumulative target is reached on the mid path, or null. */
export function periodsToTarget(labels: string[], values: number[], dates: unknown[], target: number, maxHorizon = 365): number | null {
  const p = project(labels, values, dates, Math.min(maxHorizon, Math.max(1, values.length * 4)));
  if (!p.ok) return null;
  let cum = 0;
  for (let i = 0; i < p.points.length; i++) {
    cum += p.points[i].mid;
    if (cum >= target) return i + 1;
  }
  return null;
}

// ─── opportunities ────────────────────────────────────────────────────────────
//
// The difference between "focus on weekends" and advice worth acting on is a
// computed number attached to a specific lever. Aggregates alone produced the
// former — and worse, pointed at the days that were ALREADY strongest, because
// nothing in the material said where the headroom was.
//
// Every figure below is arithmetic over measured rows: the value of closing a
// gap, not an opinion about whether to close it.

export interface WeekdayOpportunity {
  weekday: string;
  index: number;
  /** Mean shortfall per occurrence against the overall mean. */
  gapPerDay: number;
  /** Annualised-to-the-horizon value of closing the gap to the overall mean. */
  valueOverHorizon: number;
}

/**
 * Weekdays running BELOW the overall mean, worst first, with what closing each
 * gap is worth over the horizon. Days already above the mean are excluded — they
 * are not where the headroom is.
 */
export function weekdayOpportunities(
  profile: WeekdayProfile[], overallMean: number, horizonDays: number,
): WeekdayOpportunity[] {
  if (!profile.length || overallMean <= 0) return [];
  const occurrencesInHorizon = horizonDays / 7;
  return profile
    .filter(p => p.index < 1)
    .map(p => ({
      weekday: p.weekday,
      index: p.index,
      gapPerDay: overallMean - p.mean,
      valueOverHorizon: (overallMean - p.mean) * occurrencesInHorizon,
    }))
    .sort((a, b) => b.valueOverHorizon - a.valueOverHorizon);
}

export interface LaggardOpportunity {
  label: string;
  value: number;
  /** What this entity would add if it performed at the median. */
  upliftToMedian: number;
}

/**
 * Entities below the median, with the value of lifting each TO the median. The
 * median rather than the mean deliberately: a single dominant location drags the
 * mean up and makes every other site look like a failure.
 */
export function laggards(
  labels: string[], values: number[], take = 3,
): { median: number; laggards: LaggardOpportunity[]; totalUplift: number } {
  const pairs = labels
    .map((label, i) => ({ label, value: values[i] }))
    .filter(p => p.label && Number.isFinite(p.value));
  if (pairs.length < 3) return { median: 0, laggards: [], totalUplift: 0 };
  const { median } = summaryStats(pairs.map(p => p.value));
  const below = pairs
    .filter(p => p.value < median)
    .map(p => ({ label: p.label, value: p.value, upliftToMedian: median - p.value }))
    .sort((a, b) => b.upliftToMedian - a.upliftToMedian);
  return {
    median,
    laggards: below.slice(0, take),
    totalUplift: below.reduce((s, p) => s + p.upliftToMedian, 0),
  };
}

// ─── traffic versus ticket ────────────────────────────────────────────────────
//
// Revenue = guests x average check. Knowing WHICH moved is the difference between
// a marketing problem and a merchandising one, and it is the first thing an
// analyst decomposes. "Monday is 22% below average" is an observation; "Monday is
// down on traffic, not ticket" is a diagnosis that points at a different fix.
//
// Labor is deliberately absent: R365 stopped carrying laborCost and laborPct on
// 2022-02-13, so margin and contribution cannot be computed for any recent window
// and must not be implied.

export interface Decomposition {
  weekday: string;
  /** Guests on this weekday relative to the average day. */
  trafficIndex: number;
  /** Average check on this weekday relative to the average day. */
  ticketIndex: number;
  avgCheck: number;
  /** Which factor accounts for more of the deviation from an average day. */
  driver: 'traffic' | 'ticket' | 'both' | 'neither';
}

/**
 * Split each weekday's deviation into a traffic component and a ticket
 * component. Indices multiply back to the revenue index, so a day at 0.78x
 * revenue with 0.80x traffic and 0.98x ticket is a footfall problem.
 */
export function decomposeByWeekday(
  dates: unknown[], revenue: number[], guests: number[],
): Decomposition[] {
  const buckets = new Map<number, { rev: number; gst: number; n: number }>();
  for (let i = 0; i < Math.min(dates.length, revenue.length, guests.length); i++) {
    const d = parseBusinessDate(dates[i]);
    if (!d || !Number.isFinite(revenue[i]) || !Number.isFinite(guests[i]) || guests[i] <= 0) continue;
    const k = d.getUTCDay();
    if (!buckets.has(k)) buckets.set(k, { rev: 0, gst: 0, n: 0 });
    const b = buckets.get(k)!;
    b.rev += revenue[i]; b.gst += guests[i]; b.n += 1;
  }
  const all = [...buckets.values()];
  if (!all.length) return [];
  const totalRev = all.reduce((s, b) => s + b.rev, 0);
  const totalGst = all.reduce((s, b) => s + b.gst, 0);
  const totalN = all.reduce((s, b) => s + b.n, 0);
  if (!totalN || !totalGst) return [];
  const meanRevPerDay = totalRev / totalN;
  const meanGstPerDay = totalGst / totalN;
  const meanCheck = totalRev / totalGst;

  return [...buckets.entries()]
    .filter(([, b]) => b.n >= 2)
    .map(([k, b]) => {
      const revPerDay = b.rev / b.n;
      const gstPerDay = b.gst / b.n;
      const avgCheck = b.rev / b.gst;
      const trafficIndex = meanGstPerDay ? gstPerDay / meanGstPerDay : 1;
      const ticketIndex = meanCheck ? avgCheck / meanCheck : 1;
      // The driver names what is DRAGGING A DAY DOWN, so it is only assigned to
      // days below parity. An above-average day would otherwise be labelled a
      // "traffic" story purely because one weak day pulls the mean down — every
      // normal day then reads as +4% traffic, which invites the model to
      // recommend against a day that is performing fine.
      const revenueIndex = trafficIndex * ticketIndex;
      const MATERIAL = 0.03;
      let driver: Decomposition['driver'] = 'neither';
      if (revenueIndex < 1 - MATERIAL) {
        const tShort = Math.max(0, 1 - trafficIndex);
        const kShort = Math.max(0, 1 - ticketIndex);
        if (tShort >= MATERIAL && kShort >= MATERIAL && Math.abs(tShort - kShort) < MATERIAL) driver = 'both';
        else driver = tShort >= kShort ? 'traffic' : 'ticket';
      }
      return { weekday: WEEKDAYS[k], trafficIndex, ticketIndex, avgCheck, driver };
    })
    .sort((a, b) => a.trafficIndex * a.ticketIndex - b.trafficIndex * b.ticketIndex);
}
