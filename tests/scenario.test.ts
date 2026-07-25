// Counterfactual parsing and pricing.
//
// THE BUG THIS FILE EXISTS FOR: asked "What if I close on Mondays?", the system
// answered "Close on Mondays." — and then, two sentences later, said closing
// would cost $53,256. It read a priced OPPORTUNITY (lifting Monday to the
// average is worth $X) as an argument for removing Monday.
//
// So the property under test is not "does it parse" but "does the sign survive".
// A removal must price as a NEGATIVE number and must say so in words, before any
// upside figure is in front of the model.

import { describe, it, expect } from 'vitest';
import { parseScenario, priceScenario, scenarioBlock } from '../src/agents/scenario.js';
import type { WeekdayProfile, SummaryStats } from '../src/agents/business-stats.js';

const LOCATIONS = ['Bird Road', 'Kendall', 'Islamorada', 'Miami Beach', 'N Miami Beach'];

// Keyed the way business-stats actually emits them: three letters, not words.
// A profile keyed 'Mon' and a scenario carrying 'Monday' never match, and the
// scenario silently prices as unmeasurable — so the fixture uses the real keys.
const weekday: WeekdayProfile[] = [
  { weekday: 'Sat', n: 8, mean: 77_000, index: 1.40 },
  { weekday: 'Sun', n: 8, mean: 60_500, index: 1.10 },
  { weekday: 'Fri', n: 8, mean: 57_750, index: 1.05 },
  { weekday: 'Thu', n: 8, mean: 55_000, index: 1.00 },
  { weekday: 'Wed', n: 8, mean: 52_250, index: 0.95 },
  { weekday: 'Tue', n: 8, mean: 49_500, index: 0.90 },
  { weekday: 'Mon', n: 8, mean: 38_500, index: 0.70 },
];
const stats: SummaryStats = {
  n: 56, total: 3_080_000, mean: 55_000, median: 55_000,
  stdev: 11_000, cv: 0.2, min: 38_500, max: 77_000,
};

describe('parseScenario — a proposal, not a statement', () => {
  it('reads the action and the day out of a what-if', () => {
    const s = parseScenario('What if I close on Mondays?', LOCATIONS);
    expect(s).not.toBeNull();
    expect(s!.action).toBe('close');
    expect(s!.sign).toBe('removes');
    // value is the statistics key; label is the word for prose.
    expect(s!.target).toEqual({ kind: 'weekday', value: 'Mon', label: 'Monday' });
  });

  it('accepts the other natural phrasings of the same proposal', () => {
    for (const q of [
      'should we close on Mondays',
      'would it be worth shutting Mondays',
      'thinking about going dark on Monday',
      'suppose we stop trading on Mondays',
    ]) {
      const s = parseScenario(q, LOCATIONS);
      expect(s, q).not.toBeNull();
      expect(s!.action, q).toBe('close');
      expect(s!.target.label, q).toBe('Monday');
    }
  });

  it('requires a FRAME — a statement of current practice is not a proposal', () => {
    // "we close at 6 on Mondays" describes what already happens. Pricing it as a
    // counterfactual would invent a decision the operator never raised.
    expect(parseScenario('we close at 6pm on Mondays', LOCATIONS)).toBeNull();
    expect(parseScenario('revenue on Mondays', LOCATIONS)).toBeNull();
    expect(parseScenario('how much did we take last Monday', LOCATIONS)).toBeNull();
  });

  it('requires an ACTION — a bare hypothetical is not priceable', () => {
    expect(parseScenario('what if the weather is bad', LOCATIONS)).toBeNull();
    expect(parseScenario('should I be worried', LOCATIONS)).toBeNull();
  });

  it('prefers a weekday over a location, and takes the longest location name', () => {
    const both = parseScenario('what if I close Kendall on Mondays', LOCATIONS);
    expect(both!.target).toEqual({ kind: 'weekday', value: 'Mon', label: 'Monday' });

    const loc = parseScenario('what if we close N Miami Beach', LOCATIONS);
    expect(loc!.target).toEqual({ kind: 'location', value: 'N Miami Beach', label: 'N Miami Beach' });
  });
});

describe('priceScenario — the sign is the answer', () => {
  const s = parseScenario('What if I close on Mondays?', LOCATIONS)!;

  it('prices a closure as a LOSS, not an opportunity', () => {
    const p = priceScenario(s, { weekday, stats, horizonDays: 30 });
    expect(p.unpriceable).toBe(false);
    // 38,500 x (30/7) = 165,000
    expect(p.deltaOverHorizon).toBeCloseTo(-165_000, 0);
    expect(p.deltaOverHorizon).toBeLessThan(0);
    expect(p.headline).toMatch(/REMOVES/);
    expect(p.headline).toMatch(/cost, not an opportunity/);
  });

  it('offers the alternative and shows it beats the proposal', () => {
    const p = priceScenario(s, { weekday, stats, horizonDays: 30 });
    // Lifting Monday to an average day: (55,000 - 38,500) x 30/7 = 70,714
    expect(p.alternative).toMatch(/Lifting Monday/);
    expect(p.alternative).toMatch(/\$70,714/);
    // and it names the swing between the two courses of action
    expect(p.alternative).toMatch(/swing of \$235,714/);
  });

  it('states that the saving from not opening cannot be computed', () => {
    // Revenue is the only side of the ledger this warehouse has. A closure
    // decision turns on the cost side, so answering it as if revenue settled it
    // would be the more dangerous version of the same inversion.
    const p = priceScenario(s, { weekday, stats, horizonDays: 30 });
    expect(p.basis.join(' ')).toMatch(/No labour data/);
    expect(p.basis.join(' ')).toMatch(/net effect is unknown/);
  });

  it('refuses rather than guesses when the weekday was never measured', () => {
    const p = priceScenario(s, { weekday: weekday.filter(w => w.weekday !== 'Mon'), stats, horizonDays: 30 });
    expect(p.unpriceable).toBe(true);
    expect(p.deltaOverHorizon).toBe(0);
    expect(p.headline).toMatch(/cannot price/);
  });

  it('prices opening a day as a GAIN, with the assumption attached', () => {
    const open = parseScenario('what if we open on Mondays', LOCATIONS)!;
    const p = priceScenario(open, { weekday, stats, horizonDays: 30 });
    expect(p.deltaOverHorizon).toBeGreaterThan(0);
    expect(p.headline).toMatch(/ADD/);
    expect(p.basis.join(' ')).toMatch(/usually will not/);
  });

  it('prices closing a LOCATION off its measured revenue and flags the missing cost side', () => {
    const loc = parseScenario('should we close Islamorada', LOCATIONS)!;
    const p = priceScenario(loc, {
      weekday, stats, horizonDays: 30,
      locations: { labels: ['Bird Road', 'Islamorada', 'Kendall'], values: [846_092, 347_000, 700_000] },
      median: 700_000,
    });
    expect(p.deltaOverHorizon).toBe(-347_000);
    expect(p.headline).toMatch(/REMOVES/);
    expect(p.basis.join(' ')).toMatch(/whether the site is PROFITABLE cannot be determined/);
    expect(p.alternative).toMatch(/median location/);
  });

  it('declines a location it never measured instead of pricing zero', () => {
    const loc = parseScenario('should we close Kendall', LOCATIONS)!;
    const p = priceScenario(loc, {
      weekday, stats, horizonDays: 30,
      locations: { labels: ['Bird Road'], values: [846_092] },
    });
    expect(p.unpriceable).toBe(true);
  });

  it('prices a price move only when unit economics were measured', () => {
    const raise = parseScenario('what if we raise prices', LOCATIONS)!;
    expect(priceScenario(raise, { weekday, stats, horizonDays: 30 }).unpriceable).toBe(true);

    const priced = priceScenario(raise, {
      weekday, stats, horizonDays: 30, avgCheck: 15.08, totalGuests: 200_000,
    });
    expect(priced.unpriceable).toBe(false);
    expect(priced.deltaOverHorizon).toBeGreaterThan(0);
    // The elasticity caveat is the whole answer and must be present.
    expect(priced.basis.join(' ')).toMatch(/holds guest counts fixed/);
  });
});

describe('scenarioBlock — what the model actually reads', () => {
  const s = parseScenario('What if I close on Mondays?', LOCATIONS)!;
  const p = priceScenario(s, { weekday, stats, horizonDays: 30 });
  const block = scenarioBlock(s, p);

  it('states the direction in a word the model cannot misread', () => {
    expect(block).toMatch(/effect on revenue: REMOVES/);
  });

  it('forbids opening with the proposed action as advice', () => {
    expect(block).toMatch(/Do NOT open by recommending the proposed action/);
  });

  it('says the user proposed this, so the model evaluates rather than advises', () => {
    expect(block).toMatch(/the user proposed this/);
  });
});
