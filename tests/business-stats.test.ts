// Deterministic statistics and projection — the whole point of this file is that
// these values are checkable by hand. No mocks, no model, no network.
//
// The properties that matter most are the refusals: a projection that quietly
// extrapolates a quarter from three days is worse than no projection at all.

import { describe, it, expect } from 'vitest';
import {
  summaryStats, leastSquares, growthRate, concentration, weekdaySeasonality,
  outliers, project, chooseMethod, periodsToTarget, parseBusinessDate,
  weekdayOpportunities, laggards, decomposeByWeekday,
  MIN_OBSERVATIONS, MIN_SEASONAL_OBSERVATIONS,
} from '../src/agents/business-stats.js';
import { classifyIntent, frameHypothesis, extractEntity } from '../src/agents/business-intent.js';

describe('summaryStats', () => {
  it('computes hand-checkable values', () => {
    const s = summaryStats([2, 4, 4, 4, 5, 5, 7, 9]);
    expect(s.n).toBe(8);
    expect(s.total).toBe(40);
    expect(s.mean).toBe(5);
    expect(s.median).toBe(4.5);
    expect(s.stdev).toBeCloseTo(2.138, 2);   // sample stdev, n-1
    expect(s.min).toBe(2);
    expect(s.max).toBe(9);
  });

  it('survives empty and single-value input', () => {
    expect(summaryStats([]).n).toBe(0);
    const one = summaryStats([42]);
    expect(one.mean).toBe(42);
    expect(one.stdev).toBe(0);      // no spread from one observation
  });

  it('ignores non-finite values rather than producing NaN', () => {
    expect(summaryStats([1, NaN, 3, Infinity]).n).toBe(2);
  });
});

describe('leastSquares', () => {
  it('recovers an exact line', () => {
    const t = leastSquares([10, 20, 30, 40, 50]);
    expect(t.slope).toBeCloseTo(10, 6);
    expect(t.intercept).toBeCloseTo(10, 6);
    expect(t.r2).toBeCloseTo(1, 6);
    expect(t.direction).toBe('rising');
  });

  it('detects a falling series', () => {
    expect(leastSquares([50, 40, 30, 20]).direction).toBe('falling');
  });

  it('calls a materially flat series flat, not "rising by 0.0001"', () => {
    const t = leastSquares([1000, 1000.1, 1000, 1000.1, 1000]);
    expect(t.direction).toBe('flat');
  });

  it('reports low r2 on noise so the caller can distrust the slope', () => {
    expect(leastSquares([10, 90, 20, 80, 30, 70]).r2).toBeLessThan(0.5);
  });
});

describe('growthRate', () => {
  it('measures first to last as a percentage', () => {
    expect(growthRate([100, 150])).toBeCloseTo(50, 6);
    expect(growthRate([200, 100])).toBeCloseTo(-50, 6);
  });
  it('returns 0 rather than Infinity when the base is zero', () => {
    expect(growthRate([0, 100])).toBe(0);
  });
});

describe('concentration', () => {
  it('flags a single dominant entity', () => {
    const c = concentration([90, 5, 3, 2]);
    expect(c.topShare).toBeCloseTo(90, 6);
    expect(c.entitiesToHalf).toBe(1);
    expect(c.hhi).toBeGreaterThan(0.8);
  });

  it('reports a flat distribution as unconcentrated', () => {
    const c = concentration([25, 25, 25, 25]);
    expect(c.hhi).toBeCloseTo(0.25, 6);
    expect(c.entitiesToHalf).toBe(2);
  });

  it('handles empty and all-zero input', () => {
    expect(concentration([]).hhi).toBe(0);
    expect(concentration([0, 0]).hhi).toBe(0);
  });
});

describe('parseBusinessDate', () => {
  it('reads the warehouse forms', () => {
    expect(parseBusinessDate(20260721)?.getUTCDate()).toBe(21);
    expect(parseBusinessDate('2026-07-21')?.getUTCMonth()).toBe(6);
  });
  it('rejects junk instead of inventing a date', () => {
    expect(parseBusinessDate('not a date')).toBeNull();
    expect(parseBusinessDate(20261399)).toBeNull();
    expect(parseBusinessDate(null)).toBeNull();
  });
});

describe('weekdaySeasonality', () => {
  it('indexes each weekday against the overall mean', () => {
    // Built from a real Date so the series never rolls past a month end.
    const dates: number[] = [];
    const values: number[] = [];
    const cursor = new Date(Date.UTC(2026, 6, 6));   // Monday
    for (let i = 0; i < 28; i++) {
      dates.push(Number(cursor.toISOString().slice(0, 10).replace(/-/g, '')));
      values.push(cursor.getUTCDay() === 6 ? 2000 : 1000);
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    const profile = weekdaySeasonality(dates, values);
    expect(profile[0].weekday).toBe('Sat');
    expect(profile[0].index).toBeGreaterThan(1.5);
    expect(profile.every(p => p.n >= 2)).toBe(true);
  });

  it('will not report a weekday it has seen only once', () => {
    const profile = weekdaySeasonality([20260713, 20260714], [100, 5000]);
    expect(profile).toEqual([]);   // one Monday and one Tuesday prove nothing
  });
});

describe('outliers', () => {
  it('finds the spike and names it', () => {
    const labels = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'spike'];
    const values = [100, 102, 98, 101, 99, 100, 103, 400];
    const o = outliers(labels, values, 2);
    expect(o[0].label).toBe('spike');
    expect(o[0].direction).toBe('high');
  });

  it('reports nothing on a flat series instead of dividing by zero', () => {
    expect(outliers(['a', 'b'], [5, 5])).toEqual([]);
  });
});

describe('weekdayOpportunities — where the headroom is, not where the strength is', () => {
  // The live system recommended "focus on Saturday and Sunday" — the two days
  // already running at 1.24x and 1.14x. Nothing in the material said where the
  // GAP was, so this computes it. Days above the mean are excluded on purpose.
  const profile = [
    { weekday: 'Sat', n: 6, mean: 71000, index: 1.24 },
    { weekday: 'Sun', n: 6, mean: 65000, index: 1.14 },
    { weekday: 'Wed', n: 6, mean: 51000, index: 0.89 },
    { weekday: 'Mon', n: 6, mean: 46000, index: 0.80 },
  ];

  it('excludes the days that are already above average', () => {
    const ops = weekdayOpportunities(profile, 57500, 30);
    expect(ops.map(o => o.weekday)).not.toContain('Sat');
    expect(ops.map(o => o.weekday)).not.toContain('Sun');
  });

  it('ranks the weakest day first and prices the gap over the horizon', () => {
    const ops = weekdayOpportunities(profile, 57500, 28);   // 4 occurrences each
    expect(ops[0].weekday).toBe('Mon');
    expect(ops[0].gapPerDay).toBeCloseTo(11500, 6);
    expect(ops[0].valueOverHorizon).toBeCloseTo(11500 * 4, 6);
  });

  it('returns nothing on empty or degenerate input', () => {
    expect(weekdayOpportunities([], 100, 30)).toEqual([]);
    expect(weekdayOpportunities(profile, 0, 30)).toEqual([]);
  });
});

describe('laggards — measured against the MEDIAN, not the mean', () => {
  it('prices lifting each below-median entity to the median', () => {
    // One dominant site drags the mean up and makes healthy sites look failing,
    // which is why the median is the benchmark here.
    const labels = ['Bird Road', 'Islamorada', 'Kendall', 'Doral', 'Sweetwater'];
    const values = [151000, 98000, 40000, 22000, 4000];
    const r = laggards(labels, values, 3);
    expect(r.median).toBe(40000);
    expect(r.laggards[0].label).toBe('Sweetwater');
    expect(r.laggards[0].upliftToMedian).toBe(36000);
    expect(r.totalUplift).toBe(36000 + 18000);          // Sweetwater + Doral
  });

  it('declines to judge fewer than three entities', () => {
    expect(laggards(['a', 'b'], [10, 20]).laggards).toEqual([]);
  });
});

describe('decomposeByWeekday — traffic versus ticket', () => {
  // Revenue = guests x average check. Which one moved decides whether the fix is
  // marketing or merchandising, and an analyst splits it before recommending.
  const build = (weakDay: number, mode: 'traffic' | 'ticket') => {
    const dates: number[] = [], rev: number[] = [], gst: number[] = [];
    const cursor = new Date(Date.UTC(2026, 5, 1));
    for (let i = 0; i < 28; i++) {
      const weak = cursor.getUTCDay() === weakDay;
      // Baseline: 1000 guests at $15. Weak day loses either footfall or spend.
      const guests = weak && mode === 'traffic' ? 700 : 1000;
      const check = weak && mode === 'ticket' ? 10.5 : 15;
      dates.push(Number(cursor.toISOString().slice(0, 10).replace(/-/g, '')));
      gst.push(guests); rev.push(guests * check);
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    return { dates, rev, gst };
  };

  it('attributes a footfall shortfall to TRAFFIC', () => {
    const { dates, rev, gst } = build(1, 'traffic');       // Monday
    const d = decomposeByWeekday(dates, rev, gst).find(x => x.weekday === 'Mon')!;
    expect(d.driver).toBe('traffic');
    expect(d.trafficIndex).toBeLessThan(0.9);
    expect(d.ticketIndex).toBeCloseTo(1, 1);               // spend per guest unchanged
  });

  it('attributes a spend shortfall to TICKET', () => {
    const { dates, rev, gst } = build(1, 'ticket');
    const d = decomposeByWeekday(dates, rev, gst).find(x => x.weekday === 'Mon')!;
    expect(d.driver).toBe('ticket');
    expect(d.trafficIndex).toBeCloseTo(1, 1);              // same guests came in
    expect(d.ticketIndex).toBeLessThan(0.9);
  });

  it('assigns a driver only to days BELOW parity', () => {
    // One weak day drags the mean down, so every normal day sits a few percent
    // ABOVE it. Labelling those "traffic" would invite a recommendation against
    // a day that is performing perfectly well.
    const { dates, rev, gst } = build(1, 'traffic');
    const rows = decomposeByWeekday(dates, rev, gst);
    const wed = rows.find(x => x.weekday === 'Wed')!;
    expect(wed.trafficIndex).toBeGreaterThan(1);     // genuinely above the mean
    expect(wed.driver).toBe('neither');              // but not a problem to fix
    expect(rows.filter(r => r.driver !== 'neither').map(r => r.weekday)).toEqual(['Mon']);
  });

  it('needs guests to decompose at all, and says nothing without them', () => {
    const { dates, rev } = build(1, 'traffic');
    expect(decomposeByWeekday(dates, rev, [])).toEqual([]);
    expect(decomposeByWeekday(dates, rev, rev.map(() => 0))).toEqual([]);
  });
});

describe('project — refusals come first', () => {
  const dates = (n: number) => Array.from({ length: n }, (_, i) => 20260701 + i);

  it('REFUSES to project from too few observations', () => {
    const p = project(['a', 'b', 'c'], [10, 20, 30], dates(3), 30);
    expect(p.ok).toBe(false);
    if (!p.ok) {
      expect(p.reason).toContain(`at least ${MIN_OBSERVATIONS}`);
      expect(p.observations).toBe(3);
    }
  });

  it('refuses a nonsensical horizon', () => {
    const p = project(['a'], [1, 2, 3, 4, 5, 6], dates(6), 0);
    expect(p.ok).toBe(false);
  });
});

describe('project — output contract', () => {
  const mk = (n: number, f: (i: number) => number) => ({
    labels: Array.from({ length: n }, (_, i) => `d${i}`),
    values: Array.from({ length: n }, (_, i) => f(i)),
    dates: Array.from({ length: n }, (_, i) => 20260701 + i),
  });

  it('always returns a RANGE, never a bare point estimate', () => {
    const { labels, values, dates } = mk(20, i => 1000 + i * 10 + (i % 3) * 40);
    const p = project(labels, values, dates, 7);
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.points).toHaveLength(7);
    for (const pt of p.points) {
      expect(pt.low).toBeLessThanOrEqual(pt.mid);
      expect(pt.mid).toBeLessThanOrEqual(pt.high);
    }
    expect(p.totalLow).toBeLessThanOrEqual(p.totalMid);
    expect(p.totalMid).toBeLessThanOrEqual(p.totalHigh);
  });

  it('adds period errors in QUADRATURE for the total, not linearly', () => {
    // Summing per-period bands assumes all errors move together — the worst
    // case. On live data that gave a plus-or-minus 48% range on a monthly
    // total, which is not actionable. Independent errors add in quadrature.
    const { labels, values, dates } = mk(28, i => 57000 + (i % 7) * 4000);
    const p = project(labels, values, dates, 30);
    if (!p.ok) throw new Error('expected a projection');
    const linearSum = p.points.reduce((s, pt) => s + (pt.high - pt.low) / 2, 0);
    const actualBand = (p.totalHigh - p.totalLow) / 2;
    expect(actualBand).toBeLessThan(linearSum);          // tighter than naive
    expect(actualBand).toBeGreaterThan(0);               // but still a real band
    // Quadrature over 30 periods should be several times tighter.
    expect(actualBand * 3).toBeLessThan(linearSum);
    // The total mid must still equal the sum of the mid path.
    const midSum = p.points.reduce((s, pt) => s + pt.mid, 0);
    expect(p.totalMid).toBeCloseTo(midSum, 6);
  });

  it('widens each period GENTLY, not with sqrt(h)', () => {
    // A single future period's interval is the residual spread, inflated only by
    // sqrt(1 + h/n). Growing it with sqrt(h) claimed day 30 was 5x less certain
    // than day 1 and drew a band spanning the whole chart on live data.
    const { labels, values, dates } = mk(20, i => 1000 + i * 5 + (i % 4) * 60);
    const p = project(labels, values, dates, 10);
    if (!p.ok) throw new Error('expected a projection');
    const first = p.points[0].high - p.points[0].low;
    const last = p.points[9].high - p.points[9].low;
    expect(last).toBeGreaterThan(first);              // still widens
    expect(last).toBeLessThan(first * 1.5);           // but gently — sqrt(h) would be ~3.2x
  });

  it('keeps a far-horizon single-period band within reach of the near one', () => {
    const { labels, values, dates } = mk(28, i => 57000 + (i % 7) * 9000);
    const p = project(labels, values, dates, 30);
    if (!p.ok) throw new Error('expected a projection');
    const near = p.points[0].high - p.points[0].low;
    const far = p.points[29].high - p.points[29].low;
    expect(far / near).toBeLessThan(1.6);             // sqrt(1+30/28) ~ 1.44
  });

  it('never projects a negative value for a non-negative metric', () => {
    const { labels, values, dates } = mk(12, i => Math.max(0, 500 - i * 60));
    const p = project(labels, values, dates, 20);
    if (!p.ok) throw new Error('expected a projection');
    expect(p.points.every(pt => pt.low >= 0 && pt.mid >= 0)).toBe(true);
  });

  it('a weekday-seasonal projection VARIES by weekday instead of going flat', () => {
    // Four weeks from Monday 2026-07-06, Saturdays at double. Dates are built
    // from a real Date so the series cannot roll past the end of a month —
    // 20260733 is not a date, and parseBusinessDate rightly rejects it.
    const dates: number[] = [], values: number[] = [], labels: string[] = [];
    const cursor = new Date(Date.UTC(2026, 6, 6));
    for (let i = 0; i < 28; i++) {
      const ymd = Number(cursor.toISOString().slice(0, 10).replace(/-/g, ''));
      dates.push(ymd); labels.push(String(ymd));
      values.push(cursor.getUTCDay() === 6 ? 20000 : 10000);   // Saturday
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    const p = project(labels, values, dates, 14);
    if (!p.ok) throw new Error('expected a projection');
    expect(p.method).toBe('weekday_seasonal');
    const mids = p.points.map(pt => pt.mid);
    const spread = Math.max(...mids) / Math.min(...mids);
    expect(spread).toBeGreaterThan(1.3);   // the weekly shape survives into the forecast
  });

  it('labels projected periods with real dates, not +1/+2', () => {
    const { labels, values, dates } = mk(20, i => 1000 + i);
    const p = project(labels, values, dates, 3);
    if (!p.ok) throw new Error('expected a projection');
    expect(p.points[0].label).toMatch(/^[A-Z][a-z]{2} \d{1,2}$/);
  });

  it('always states its assumptions', () => {
    const { labels, values, dates } = mk(10, i => 100 + i);
    const p = project(labels, values, dates, 5);
    if (!p.ok) throw new Error('expected a projection');
    expect(p.assumptions.length).toBeGreaterThan(0);
    expect(p.assumptions.join(' ')).toMatch(/trend|average/);
  });

  it('drops confidence to low when the horizon outruns the history', () => {
    const { labels, values, dates } = mk(20, i => 1000 + i);
    const p = project(labels, values, dates, 60);
    if (!p.ok) throw new Error('expected a projection');
    expect(p.confidence).toBe('low');
    expect(p.confidenceReason).toContain('exceeds the history');
  });

  it('is confident on a long, calm series', () => {
    const { labels, values, dates } = mk(30, i => 1000 + i * 2);
    const p = project(labels, values, dates, 7);
    if (!p.ok) throw new Error('expected a projection');
    expect(p.confidence).toBe('high');
  });
});

describe('chooseMethod — honest, not always the fanciest', () => {
  const dates = (n: number) => Array.from({ length: n }, (_, i) => 20260701 + i);

  it('falls back to run-rate when there is no usable trend', () => {
    const noisy = [500, 100, 480, 90, 510, 95, 495, 105];
    expect(chooseMethod(noisy, dates(8))).toBe('run_rate');
  });

  it('uses least squares on a clean short trend', () => {
    expect(chooseMethod([10, 20, 30, 40, 50, 60], dates(6))).toBe('least_squares');
  });

  it('uses weekday seasonality once there is enough history', () => {
    const n = MIN_SEASONAL_OBSERVATIONS + 7;
    const values = Array.from({ length: n }, (_, i) => 1000 + i);
    expect(chooseMethod(values, dates(n))).toBe('weekday_seasonal');
  });
});

describe('periodsToTarget', () => {
  it('says how many periods a cumulative target takes', () => {
    const n = 14;
    const labels = Array.from({ length: n }, (_, i) => `d${i}`);
    const values = Array(n).fill(100);
    const dates = Array.from({ length: n }, (_, i) => 20260701 + i);
    expect(periodsToTarget(labels, values, dates, 500)).toBe(5);
  });

  it('returns null rather than guessing when the series is too short', () => {
    expect(periodsToTarget(['a'], [1, 2], [20260701, 20260702], 1000)).toBeNull();
  });
});

describe('classifyIntent — deterministic routing, descriptive by default', () => {
  it('routes the phrasings real users actually type', () => {
    // Every one of these was either observed in production or is an obvious
    // variant of it. "How to crease revenue?" was typed by a real user: the typo
    // destroyed "increase", so "how to" had to carry the classification alone.
    for (const q of [
      'How to crease revenue?',
      'how to increase revenue',
      'how to grow sales',
      'what can I do about Kendall',
      'best way to improve average check',
      'ways to reduce labor',
      'strategy for next quarter',
      'when will we hit $500k',
      'are we on track',
      'forecast sales',
      'what if I close Mondays',
    ]) {
      expect(classifyIntent(q).intent, q).toBe('prescriptive');
    }
  });

  it('does NOT hijack a lookup that merely contains an intent verb', () => {
    // A bare verb is a weak signal; a past-tense marker outranks it.
    for (const q of [
      'what was our growth last month',
      'show me the increase by location',
      'how much did revenue grow last week',
    ]) {
      expect(classifyIntent(q).intent, q).toBe('descriptive');
    }
  });

  it('routes advice and forecast questions to the business graph', () => {
    for (const q of [
      'what should I do to increase revenue',
      'will we hit $50k next month',
      'what if I close Kendall on Mondays',
      'how do I improve average check',
      'are we on track for the quarter',
      'forecast sales for next week',
    ]) {
      expect(classifyIntent(q).intent).toBe('prescriptive');
    }
  });

  it('keeps plain lookups on the descriptive path', () => {
    for (const q of [
      'what were sales last week',
      'top selling items',
      'show me revenue by location',
      'how much did Bird Road do yesterday',
      'average sales by location this week',
    ]) {
      expect(classifyIntent(q).intent).toBe('descriptive');
    }
  });

  it('flags a mixed question as unconfident but still prescriptive', () => {
    const r = classifyIntent('what were sales last week and will we beat it next week');
    expect(r.intent).toBe('prescriptive');
    expect(r.confident).toBe(false);
  });

  it('proposes descriptive but ASKS for arbitration when nothing matches', () => {
    // This assertion used to demand confident=true. That was the bug: an
    // unmatched question has no evidence either way, and calling it a confident
    // lookup is how a forecast request got answered with a lookup. Per the spec,
    // ambiguity — and only ambiguity — earns a model call.
    const r = classifyIntent('completely unrelated gibberish');
    expect(r.intent).toBe('descriptive');    // the safe proposal
    expect(r.ambiguous).toBe(true);          // but not settled
    expect(r.confident).toBe(false);
  });

  it('settles the common cases with NO model call at all', () => {
    for (const q of ['what were sales last week', 'top selling items', 'how to increase revenue', 'will we hit $200k next month']) {
      expect(classifyIntent(q).ambiguous, q).toBe(false);
    }
  });
});

describe('ambiguity — the only thing that earns a model call', () => {
  it('is NOT ambiguous when a question form or a past marker settles it', () => {
    expect(classifyIntent('how to increase revenue').ambiguous).toBe(false);
    expect(classifyIntent('what were sales last week').ambiguous).toBe(false);
  });

  it('IS ambiguous when nothing matches at all', () => {
    // No evidence in either direction. Treating this as confidently descriptive
    // is how a real forecast request got answered with a lookup.
    const r = classifyIntent('revenue for the next 30 days');
    expect(r.ambiguous).toBe(true);
  });

  it('IS ambiguous when a question form and a past marker both fire', () => {
    const r = classifyIntent('what were sales last week and will we beat it');
    expect(r.intent).toBe('prescriptive');   // the proposal
    expect(r.ambiguous).toBe(true);          // but arbitrate it
  });

  it('IS ambiguous on a bare intent verb with no question form', () => {
    expect(classifyIntent('revenue growth').ambiguous).toBe(true);
  });
});

describe('extractEntity', () => {
  it('finds a location named anywhere in the question', () => {
    expect(extractEntity('how do I grow Kendall')).toBe('Kendall');
    expect(extractEntity('what should I do about bird road')).toBe('Bird Road');
  });

  it('prefers the LONGEST match so a substring cannot win', () => {
    // "Miami Beach" is a substring of "N Miami Beach" — the specific one must win.
    expect(extractEntity('forecast for N Miami Beach')).toBe('N Miami Beach');
  });

  it('returns null when no known entity is named', () => {
    expect(extractEntity('how to increase revenue')).toBeNull();
    expect(extractEntity('what about Barcelona')).toBeNull();
  });

  it('is wired into the hypothesis', () => {
    expect(frameHypothesis('how do I grow Islamorada next month').entity).toBe('Islamorada');
    expect(frameHypothesis('how do I grow revenue next month').entity).toBeNull();
  });
});

describe('frameHypothesis', () => {
  it('reads the horizon from the question', () => {
    expect(frameHypothesis('will we hit target next week').horizonDays).toBe(7);
    expect(frameHypothesis('what should I do next quarter').horizonDays).toBe(90);
    expect(frameHypothesis('how do I grow next year').horizonDays).toBe(365);
  });

  it('never looks back less far than it projects forward', () => {
    const h = frameHypothesis('will we hit $100k next quarter based on last week');
    expect(h.lookbackDays).toBeGreaterThanOrEqual(h.horizonDays);
  });

  it('asks for ALL available history when no period is named', () => {
    // Measured on the live warehouse: a 30-day request returned 28 rows and
    // self-reported LOW confidence; a 365-day request returned every row it had
    // (43) in the same time and reported HIGH confidence with a tighter band.
    expect(frameHypothesis('how to increase revenue').lookbackDays).toBe(365);
    expect(frameHypothesis('will we hit $200k next month').lookbackDays).toBe(365);
  });

  it('extracts a money target with k/m suffixes', () => {
    expect(frameHypothesis('will we hit $50,000 next month').target).toBe(50000);
    expect(frameHypothesis('can we reach $50k next month').target).toBe(50000);
    expect(frameHypothesis('is $1.5m possible next year').target).toBe(1_500_000);
  });

  it('identifies the metric being asked about', () => {
    expect(frameHypothesis('how do I increase orders').metric).toBe('orders');
    expect(frameHypothesis('should I cut labor').metric).toBe('labor cost');
    expect(frameHypothesis('what should I do').metric).toBe('revenue');   // default
  });

  it('reads a one-year lookback from the question', () => {
    const h = frameHypothesis('how to increase revenue based on the last year');
    expect(h.lookbackDays).toBe(365);
    const h2 = frameHypothesis('will we hit $200k next month based on the past year');
    expect(h2.lookbackDays).toBe(365);
    expect(h2.horizonDays).toBe(30);
  });

  it('defaults to a month when no period is named', () => {
    expect(frameHypothesis('what should I do about Kendall').horizonDays).toBe(30);
  });
});
