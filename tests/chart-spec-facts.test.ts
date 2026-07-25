// The folded "Other" bucket, and facts computed BEFORE the model writes.
//
// TWO BUGS, ONE ROOT. Asked "which location is doing worst?", one message said
// both "Lowest shown: Tampa $123,955" (computed) and "the worst-performing
// location is Bird Road, $84,492.22" (written). And the same caption opened with
// "Top: Other (8) $857,377" — naming the leftovers bucket as the top performer.
//
//   1. "Other (n)" is an artifact of fitting 17 locations into 8 bars. It is not
//      an entity and can never be the best or worst of anything.
//   2. Bars are sorted descending before folding, so the tail that disappears is
//      by construction the SMALLEST. A folded chart can name the highest and can
//      NEVER name the lowest — the honest answer is that it does not know.
//   3. Statistics computed after the model wrote were stacked on top of prose
//      produced independently, so the two could disagree. They now go in front of
//      the model as authoritative.

import { describe, it, expect } from 'vitest';
import {
  specFromResult, statsCaption, chartExtremes, computedFactsBlock,
  measureHint, buildChartSpec, wantsBottom, headlineStat, MAX_BARS,
} from '../src/agents/chart-spec.js';

/** 17 locations, which is what the real warehouse holds — more than MAX_BARS. */
const ranking = (n: number) => ({
  ranking: Array.from({ length: n }, (_, i) => ({
    location: `Loc${String(i + 1).padStart(2, '0')}`,
    totalRevenue: 200_000 - i * 10_000,
  })),
});

describe('folding marks itself', () => {
  it('records where the Other bar is, and only when one exists', () => {
    const many = specFromResult('get_location_ranking', ranking(17))!;
    expect(many.folded).toBe(17 - (MAX_BARS - 1));
    expect(many.foldedIndex).toBe(MAX_BARS - 1);
    expect(many.labels[many.foldedIndex!]).toMatch(/^Other \(\d+\)$/);

    const few = specFromResult('get_location_ranking', ranking(4))!;
    expect(few.folded).toBe(0);
    expect(few.foldedIndex).toBeNull();
  });
});

describe('chartExtremes — Other is never an entity', () => {
  it('skips the Other bucket when picking the highest', () => {
    // Other(10) sums to more than any single location, so an unguarded max
    // picks it — which is exactly what shipped.
    const spec = specFromResult('get_location_ranking', ranking(17))!;
    const other = spec.values[spec.foldedIndex!];
    expect(other).toBeGreaterThan(Math.max(...spec.values.filter((_, i) => i !== spec.foldedIndex)));

    const e = chartExtremes(spec)!;
    expect(e.highLabel).toBe('Loc01');
    expect(e.highLabel).not.toMatch(/Other/);
    expect(e.lowLabel).not.toMatch(/Other/);
  });

  it('reports that the lowest is UNRELIABLE once anything was folded', () => {
    const e = chartExtremes(specFromResult('get_location_ranking', ranking(17))!)!;
    expect(e.lowestIsReliable).toBe(false);
    expect(e.foldedCount).toBe(10);
  });

  it('reports a reliable lowest when nothing was folded', () => {
    const e = chartExtremes(specFromResult('get_location_ranking', ranking(4))!)!;
    expect(e.lowestIsReliable).toBe(true);
    expect(e.lowLabel).toBe('Loc04');
  });
});

describe('statsCaption', () => {
  it('never presents Other as the top', () => {
    const caption = statsCaption(specFromResult('get_location_ranking', ranking(17))!);
    expect(caption).not.toMatch(/Highest: Other/);
    expect(caption).not.toMatch(/^Top: Other/m);
    expect(caption).toMatch(/Highest: Loc01/);
  });

  it('says the true lowest is inside the grouped bucket rather than naming a wrong one', () => {
    const caption = statsCaption(specFromResult('get_location_ranking', ranking(17))!);
    expect(caption).toMatch(/Lowest of the 7 shown/);
    expect(caption).toMatch(/grouped as "Other" \(\$850,000 combined\)\. The true lowest is among them and is not identified here/);
  });

  it('names the lowest outright when nothing was hidden', () => {
    const caption = statsCaption(specFromResult('get_location_ranking', ranking(4))!);
    expect(caption).toMatch(/Lowest: Loc04/);
    expect(caption).not.toMatch(/not identified here/);
  });

  it('excludes the Other sum from the average, which would otherwise inflate it', () => {
    const spec = specFromResult('get_location_ranking', ranking(17))!;
    const caption = statsCaption(spec);
    const real = spec.values.filter((_, i) => i !== spec.foldedIndex);
    const realMean = real.reduce((a, b) => a + b, 0) / real.length;
    const withOther = spec.values.reduce((a, b) => a + b, 0) / spec.values.length;
    expect(Math.round(realMean)).not.toBe(Math.round(withOther));
    expect(caption).toContain(`$${Math.round(realMean).toLocaleString('en-US')}`);
  });
});

describe('computedFactsBlock — what the model must not contradict', () => {
  it('names the highest as THE answer to a "best" question', () => {
    const b = computedFactsBlock(specFromResult('get_location_ranking', ranking(17))!);
    expect(b).toMatch(/the HIGHEST location is Loc01/);
    expect(b).toMatch(/If asked which is best or top, this is the answer/);
  });

  it('FORBIDS naming a worst performer when the tail was folded away', () => {
    // This is the specific instruction that would have stopped "the
    // worst-performing location is Bird Road" from being written.
    const b = computedFactsBlock(specFromResult('get_location_ranking', ranking(17))!);
    expect(b).toMatch(/You CANNOT name the worst performer — do not name one/);
  });

  it('gives the lowest outright when the full ranking is on the chart', () => {
    const b = computedFactsBlock(specFromResult('get_location_ranking', ranking(4))!);
    expect(b).toMatch(/the LOWEST location is Loc04/);
    expect(b).not.toMatch(/CANNOT name the worst/);
  });

  it('always says Other is an artifact', () => {
    const b = computedFactsBlock(specFromResult('get_location_ranking', ranking(17))!);
    expect(b).toMatch(/"Other" is a grouping artifact, not an entity/);
  });
});

// ─── the measure the question is actually about ───────────────────────────────
//
// A get_r365_window row carries net sales, guests, average check and labour % at
// once. Shape alone cannot choose between them, so "what is our average check?"
// got a revenue chart — and prose that never mentioned average check either.

const r365 = {
  summary: [
    { location: 'Bird Road',  netSales: 200_000, guestCount: 13_000, avgCheck: 15.38, laborPct: null },
    { location: 'Kendall',    netSales: 120_000, guestCount:  9_000, avgCheck: 13.33, laborPct: null },
    { location: 'Islamorada', netSales:  80_000, guestCount:  4_000, avgCheck: 20.00, laborPct: null },
  ],
};

describe('measureHint', () => {
  it('recognises the ways an operator names average check', () => {
    for (const q of ['what is our average check', 'avg ticket this month', 'what do people spend per head', 'ticket size by location']) {
      expect(measureHint(q), q).toBe('avgCheck');
    }
  });

  it('recognises guests and labour', () => {
    expect(measureHint('how many guests did we serve')).toBe('guestCount');
    expect(measureHint('labor % by location')).toBe('laborPct');
  });

  it('returns null when the question names no metric, leaving the default order', () => {
    expect(measureHint('how did we do last week')).toBeNull();
  });
});

describe('the chart plots the metric the question named', () => {
  it('plots average check for an average-check question, not revenue', () => {
    const spec = buildChartSpec([{ name: 'get_r365_window', result: r365 }], 'what is our average check')!;
    expect(spec.title).toMatch(/Average check/);
    // Sorted by the plotted measure, so Islamorada leads on check even though it
    // is last on revenue — which is the whole point of switching measures.
    expect(spec.labels).toEqual(['Islamorada', 'Bird Road', 'Kendall']);
    expect(spec.values).toEqual([20.00, 15.38, 13.33]);
    // Under $1,000 the currency format keeps cents — $15 instead of $15.38 hides
    // real money once it is multiplied by a million guests.
    expect(statsCaption(spec)).toContain('$20.00');
  });

  it('plots net sales by default when the question names no metric', () => {
    const spec = buildChartSpec([{ name: 'get_r365_window', result: r365 }], 'how did each location do')!;
    expect(spec.values).toEqual([200_000, 120_000, 80_000]);
  });

  it('ignores a hint the rows cannot satisfy — evidence, never an override', () => {
    const spec = buildChartSpec([{ name: 'get_location_ranking', result: ranking(3) }], 'what is our average check')!;
    expect(spec.values).toEqual([200_000, 190_000, 180_000]);
  });

  it('formats a percentage measure as a percentage', () => {
    const withLabor = {
      summary: r365.summary.map((r, i) => ({ location: r.location, laborPct: 28.5 + i })),
    };
    const spec = buildChartSpec([{ name: 'get_r365_window', result: withLabor }], 'labor % by location')!;
    expect(spec.valueFormat).toBe('percent');
    expect(statsCaption(spec)).toContain('28.5%');
  });
});

// ─── round two: what the first fix exposed on live data ───────────────────────
//
// Fixing the caption surfaced three more defects, each visible only against the
// real warehouse:
//   · average check charted as "15 locations · total $233.94 · Tampa 8.3% of
//     total" — a ratio summed, and shared out of that sum.
//   · labour % charted as "total 0.0% · Highest: Coral Way 0.0%", presenting a
//     dark feed as a measurement of a business with no labour cost.
//   · "which location is doing worst?" folded away the eight smallest locations,
//     making the question unanswerable from the chart it was given.

describe('a ratio is never summed', () => {
  const many = {
    summary: Array.from({ length: 15 }, (_, i) => ({
      location: `Loc${String(i + 1).padStart(2, '0')}`,
      netSales: 100_000, guestCount: 7_000, avgCheck: 12 + i * 0.5,
    })),
  };

  it('captions a ratio with its AVERAGE, never a total', () => {
    const spec = buildChartSpec([{ name: 'get_r365_window', result: many }], 'average check by location')!;
    expect(spec.isRatio).toBe(true);
    expect(spec.subtitle).toMatch(/unweighted mean \$/);
    expect(spec.subtitle).not.toMatch(/total/);
  });

  it('omits share-of-total, which is meaningless on a ratio', () => {
    const caption = statsCaption(buildChartSpec([{ name: 'get_r365_window', result: many }], 'average check')!);
    expect(caption).not.toMatch(/% of total/);
  });

  it('TRUNCATES rather than folding, because an Other bar would be a sum of ratios', () => {
    const spec = buildChartSpec([{ name: 'get_r365_window', result: many }], 'average check')!;
    expect(spec.folded).toBeGreaterThan(0);
    expect(spec.foldedIndex).toBeNull();
    expect(spec.labels.some(l => l.startsWith('Other'))).toBe(false);
    expect(statsCaption(spec)).toMatch(/not shown/);
  });

  it('tells the model not to add them up', () => {
    const b = computedFactsBlock(buildChartSpec([{ name: 'get_r365_window', result: many }], 'average check')!);
    expect(b).toMatch(/this measure is a RATIO/);
    expect(b).toMatch(/Never add these values together/);
  });
});

describe('a dark feed is not a measurement', () => {
  it('refuses to chart a measure that is entirely zero', () => {
    // R365 has carried laborCost 0 since 2022-02-13. Charting it produced
    // "Labour % by location — total 0.0%", which reads as a real finding.
    const dark = {
      summary: Array.from({ length: 6 }, (_, i) => ({ location: `Loc${i}`, laborPct: 0 })),
    };
    expect(buildChartSpec([{ name: 'get_r365_window', result: dark }], 'labor % by location')).toBeNull();
  });

  it('still charts a measure that merely CONTAINS a zero', () => {
    const partial = {
      ranking: [{ location: 'A', totalRevenue: 0 }, { location: 'B', totalRevenue: 5_000 }],
    };
    expect(buildChartSpec([{ name: 'get_location_ranking', result: partial }])).not.toBeNull();
  });
});

describe('a "worst" question shows the bottom of the ranking', () => {
  const spec = () => buildChartSpec([{ name: 'get_location_ranking', result: ranking(17) }], 'which location is doing worst?')!;

  it('sorts ascending so the entities asked about survive the fold', () => {
    const s = spec();
    expect(s.foldedEnd).toBe('top');
    expect(s.labels[0]).toBe('Loc17');           // the actual worst, now visible
  });

  it('can NAME the worst, which a top-N chart could not', () => {
    const e = chartExtremes(spec())!;
    expect(e.lowestIsReliable).toBe(true);
    expect(e.lowLabel).toBe('Loc17');
    expect(computedFactsBlock(spec())).toMatch(/the LOWEST location is Loc17 at \$40,000\. If asked which is worst, this is the answer — name it\./);
  });

  it('and correspondingly refuses to name the BEST from a bottom chart', () => {
    const b = computedFactsBlock(spec());
    expect(b).toMatch(/You CANNOT name the best performer/);
  });

  it('leaves an ordinary ranking question sorted descending', () => {
    const s = buildChartSpec([{ name: 'get_location_ranking', result: ranking(17) }], 'top locations this week')!;
    expect(s.foldedEnd).toBe('bottom');
    expect(s.labels[0]).toBe('Loc01');
  });

  it('reads all the ways an operator asks for the bottom', () => {
    for (const q of ['which location is doing worst', 'show me the bottom performers', 'which store is weakest', 'who is underperforming', 'which site is lagging']) {
      expect(wantsBottom(q), q).toBe(true);
    }
    expect(wantsBottom('top items this week')).toBe(false);
  });
});

describe('a zero is a source that has not landed, not a result', () => {
  it('refuses to headline a zero figure', () => {
    // "Today's net sales are $0" was reported for a day that had taken $60,001:
    // R365 lands a day behind Toast. A zero here is a statement about the feed.
    expect(headlineStat([{ name: 'get_r365_window', result: { summary: [{ location: 'All', netSales: 0 }] } }])).toBeNull();
  });

  it('still headlines a real single-row figure', () => {
    const h = headlineStat([{ name: 'get_revenue_trend', result: { trend: [{ date: 20260725, revenue: 60_001.86 }] } }]);
    expect(h).toMatch(/\$60,002/);
  });
});

describe('the average of averages is not the average', () => {
  // Per-location average check meaned out at $16.76 while the guest-weighted
  // chain figure was $15.08 — an 11% error, offered as the answer to "what is
  // our average check?". A ratio can only be aggregated with its denominator,
  // which the chart rows do not carry.
  const withTotals = {
    summary: [
      { location: 'Small', netSales: 20_000, guestCount:   800, avgCheck: 25.00 },
      { location: 'Big',   netSales: 90_000, guestCount: 9_000, avgCheck: 10.00 },
    ],
    totals: { locations: 2, netSales: 110_000, guestCount: 9_800, avgCheck: 11.22 },
  };
  const spec = () => buildChartSpec([{ name: 'get_r365_window', result: withTotals }], 'what is our average check')!;

  it('carries the tool\'s own weighted roll-up rather than recomputing one', () => {
    expect(spec().chainTotal).toBe(11.22);
    // The unweighted mean of the two locations is $17.50 — nowhere near it.
    expect((25 + 10) / 2).not.toBeCloseTo(11.22, 1);
  });

  it('puts the WEIGHTED figure on the image itself, not the mean of means', () => {
    // The subtitle is baked into the PNG that reaches the phone.
    expect(spec().subtitle).toMatch(/chain-wide \$11\.22/);
    expect(spec().subtitle).not.toMatch(/17\.50/);
  });

  it('leads the caption with the chain figure and LABELS the other as unweighted', () => {
    const c = statsCaption(spec());
    // The weighted figure rides on line 1 (the subtitle); the per-location mean
    // is present but explicitly labelled so the two cannot be confused.
    expect(c.split('\n')[0]).toMatch(/chain-wide \$11\.22/);
    expect(c).toMatch(/Unweighted mean of 2 shown \$17\.50/);
    expect(c).not.toMatch(/^Average \$17\.50/m);
    // and it is not printed twice
    expect(c.match(/11\.22/g)).toHaveLength(1);
  });

  it('tells the model which one answers a company-level question', () => {
    const b = computedFactsBlock(spec());
    expect(b).toMatch(/the CHAIN-WIDE figure is \$11\.22/);
    expect(b).toMatch(/not the average of the per-location values above, which is a different and wrong number/);
  });

  it('stays silent when the tool returned no roll-up', () => {
    const spec2 = buildChartSpec([{ name: 'get_location_ranking', result: ranking(4) }])!;
    expect(spec2.chainTotal).toBeNull();
    expect(statsCaption(spec2)).not.toMatch(/Chain-wide/);
  });
});

describe('a bottom chart leads with the bottom', () => {
  it('puts the lowest first, because that is what was asked', () => {
    const c = statsCaption(buildChartSpec(
      [{ name: 'get_location_ranking', result: ranking(17) }], 'which location is doing worst?')!);
    const lines = c.split('\n');
    expect(lines[1]).toMatch(/^Lowest: Loc17/);
    expect(lines.find(l => l.startsWith('Highest'))).toMatch(/Highest of the 7 shown/);
  });
});

describe('Neo4j integers never reach the prompt as {low, high}', () => {
  it('flattens the wire shape when rendering tool data for the local model', async () => {
    // Serialised raw, a count of 3,417 arrives as {"low":3417,"high":0} and came
    // back as "between 3,417 and 3,417 (low end of the range, no high end
    // provided)" — the model read the field names as a range.
    const { renderToolData } = await import('../src/agents/local-llm.js');
    const out = renderToolData([{
      name: 'get_revenue_trend',
      result: { trend: [{ date: 20260725, revenue: 62_012.85, orders: { low: 3417, high: 0 } }] },
    }]);
    expect(out).toContain('"orders":3417');
    expect(out).not.toContain('"low"');
  });

  it('leaves a genuine two-key object alone', () => {
    // Only the exact {low:number, high:number} pair is a Neo4j integer.
    return import('../src/agents/local-llm.js').then(({ renderToolData }) => {
      const out = renderToolData([{ name: 't', result: { range: { low: 'a', high: 'b' } } }]);
      expect(out).toContain('"low":"a"');
    });
  });
});

describe('Spanish questions route like English ones', () => {
  // Voice notes made this necessary. A Spanish note asking "¿cuál sucursal está
  // por debajo de la mediana?" matched no bottom-word, so the chart folded away
  // the smallest locations and the answer named the wrong one. This group is
  // Miami-based; an English-only vocabulary silently degrades every Spanish
  // question to a top-N chart.
  it('recognises Spanish ways of asking for the bottom', () => {
    for (const q of [
      '¿cuál sucursal está por debajo de la mediana?',
      'cual tienda es la peor',
      'cuales son las tiendas con menor venta',
      'que sucursal esta mas baja',
      'tiendas rezagadas',
    ]) {
      expect(wantsBottom(q), q).toBe(true);
    }
  });

  it('does not fire on a Spanish TOP question', () => {
    expect(wantsBottom('cuales son las mejores tiendas')).toBe(false);
    expect(wantsBottom('ventas de ayer por tienda')).toBe(false);
  });

  it('reads Spanish metric names', () => {
    expect(measureHint('cual es el ticket promedio')).toBe('avgCheck');
    expect(measureHint('cuantos clientes tuvimos')).toBe('guestCount');
    expect(measureHint('cuanto pagamos de nomina')).toBe('laborPct');
  });

  it('actually flips the chart for a Spanish worst-question', () => {
    const s = buildChartSpec(
      [{ name: 'get_location_ranking', result: ranking(17) }],
      '¿cuál sucursal está por debajo de la mediana?')!;
    expect(s.foldedEnd).toBe('top');
    expect(chartExtremes(s)!.lowestIsReliable).toBe(true);
    expect(s.labels[0]).toBe('Loc17');
  });
});
