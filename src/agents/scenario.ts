// Counterfactual scenarios — "what if I close on Mondays?"
//
// WHY THIS EXISTS
//   A pressure test asked "What if I close on Mondays?" and the answer opened
//   with "Close on Mondays." — the exact opposite of what the analysis supported,
//   and then contradicted itself two sentences later by pricing the loss.
//
//   The cause was structural, not a bad completion. The business graph had no
//   representation of a proposed ACTION. It computed an OPPORTUNITIES block whose
//   every line reads "lifting X to the average is worth $N", handed that to a
//   model instructed to "lead with the recommendation", and the model dutifully
//   led with one. A question that proposes REMOVING something was fed a fact
//   sheet that only knows how to describe ADDING something.
//
// THE FIX IS A SEPARATE, DETERMINISTIC STAGE
//   A counterfactual is parsed out of the question and PRICED by arithmetic here,
//   with its sign attached. "Close Mondays" is a removal, so its value is
//   negative, and the fact sheet says so before the model ever sees the
//   opportunity lines. The model is then told, explicitly, that a what-if is to be
//   EVALUATED rather than endorsed.
//
//   Everything in this file is pure: no model, no clock, no network.

import type { WeekdayProfile, SummaryStats, LaggardOpportunity } from './business-stats.js';

/** What the operator is proposing to do. */
export type ScenarioAction =
  | 'close'          // stop trading on a day / shut a location
  | 'open'           // trade on a day we currently do not / open a site
  | 'cut_hours'      // reduce trading hours
  | 'raise_price'    // increase average check
  | 'discount';      // decrease average check to buy traffic

/**
 * Which way the action moves revenue, decided at parse time. This is the field
 * that stops the inversion: a 'removes' scenario can never be presented as an
 * opportunity, whatever the opportunity block happens to say.
 */
export type ScenarioSign = 'removes' | 'adds' | 'shifts';

export interface Scenario {
  action: ScenarioAction;
  sign: ScenarioSign;
  target: {
    kind: 'weekday' | 'location' | 'company';
    /**
     * The KEY used to look the target up in computed statistics. For a weekday
     * that is the three-letter form business-stats emits ('Mon'), not the word
     * the user typed — matching 'Monday' against a profile keyed 'Mon' finds
     * nothing and silently prices the scenario as unmeasurable.
     */
    value: string;
    /** The same target written out, for prose. */
    label: string;
  };
  /** The clause that triggered the match, for logs and for diagnosing a misparse. */
  matched: string;
}

/** Full name → the key weekdaySeasonality() and decomposeByWeekday() emit. */
const WEEKDAYS: Array<[full: string, key: string]> = [
  ['Sunday', 'Sun'], ['Monday', 'Mon'], ['Tuesday', 'Tue'], ['Wednesday', 'Wed'],
  ['Thursday', 'Thu'], ['Friday', 'Fri'], ['Saturday', 'Sat'],
];

/**
 * A what-if FRAME. Without one of these the sentence is not a counterfactual —
 * "we close at 6pm on Mondays" is a statement of fact, not a proposal, and must
 * not be priced as one.
 */
const FRAMES = [
  'what if', 'what would happen if', 'what happens if', 'if i ', 'if we ',
  'should i ', 'should we ', 'is it worth', 'would it be worth',
  'thinking about', 'considering', 'suppose i ', 'suppose we ',
] as const;

/** Action verb → (action, sign). Ordered: the longest, most specific first. */
const ACTIONS: Array<[RegExp, ScenarioAction, ScenarioSign]> = [
  [/\bcut(?:ting)? (?:back )?(?:the )?hours\b|\bshorten(?:ing)? (?:the )?hours\b|\breduc\w* (?:the )?hours\b/, 'cut_hours', 'removes'],
  [/\bclos(?:e|ing|ed)\b|\bshut(?:ting)?\b|\bstop(?:ping)? (?:trading|opening|serving)\b|\bgo(?:ing)? dark\b/, 'close', 'removes'],
  [/\bopen(?:ing)?\b|\bstart(?:ing)? (?:trading|opening|serving)\b|\badd(?:ing)? a (?:new )?(?:location|store|site|shop)\b/, 'open', 'adds'],
  [/\brais(?:e|ing)\b.*\bprices?\b|\bprices? (?:increase|rise)\b|\bincreas\w* (?:the )?prices?\b|\bput prices up\b/, 'raise_price', 'adds'],
  [/\bdiscount(?:ing|s)?\b|\bcut(?:ting)? (?:the )?prices?\b|\blower(?:ing)? (?:the )?prices?\b|\bpromo(?:tion)?\b/, 'discount', 'shifts'],
];

/**
 * Parse a counterfactual out of a question. Returns null when the sentence is
 * not proposing an action, which is the common case — the caller then behaves
 * exactly as it did before this module existed.
 *
 * Deliberately conservative: a frame AND an action verb are both required. A
 * false positive here prices a scenario nobody asked about, which is worse than
 * missing one.
 */
export function parseScenario(question: string, knownLocations: readonly string[] = []): Scenario | null {
  const q = ` ${question.toLowerCase().replace(/\s+/g, ' ').trim()} `;

  const frame = FRAMES.find(f => q.includes(f));
  if (!frame) return null;

  let action: ScenarioAction | null = null;
  let sign: ScenarioSign = 'removes';
  for (const [re, a, s] of ACTIONS) {
    if (re.test(q)) { action = a; sign = s; break; }
  }
  if (!action) return null;

  // Target: a weekday beats a location, because "close Kendall on Mondays" is
  // about the day at that site and the day is the priceable part — there is no
  // per-location daily series to price the site-day pair from.
  const weekday = WEEKDAYS.find(([full]) => q.includes(full.toLowerCase()));
  if (weekday) {
    return { action, sign, target: { kind: 'weekday', value: weekday[1], label: weekday[0] }, matched: frame.trim() };
  }

  const loc = knownLocations
    .filter(l => q.includes(l.toLowerCase()))
    .reduce<string | null>((longest, l) => (!longest || l.length > longest.length ? l : longest), null);
  if (loc) return { action, sign, target: { kind: 'location', value: loc, label: loc }, matched: frame.trim() };

  return { action, sign, target: { kind: 'company', value: 'company', label: 'the business' }, matched: frame.trim() };
}

export interface ScenarioPrice {
  /** One sentence stating the consequence WITH ITS SIGN. Leads the fact sheet. */
  headline: string;
  /** Revenue change over the horizon. Negative for a removal. */
  deltaOverHorizon: number;
  /** The arithmetic, so the number is inspectable rather than asserted. */
  basis: string[];
  /** The better-than-the-proposal alternative, when one is computable. */
  alternative: string | null;
  /** True when the scenario cannot be priced from what was measured. */
  unpriceable: boolean;
}

const money = (v: number) => (Math.abs(v) >= 1000
  ? `$${Math.round(Math.abs(v)).toLocaleString('en-US')}`
  : `$${Math.abs(v).toFixed(2)}`);

export interface PricingInputs {
  weekday: WeekdayProfile[];
  stats: SummaryStats;
  horizonDays: number;
  /** Cross-section values by location, for a site-level scenario. */
  locations?: { labels: string[]; values: number[] };
  median?: number;
  laggards?: LaggardOpportunity[];
  /** Measured average check, for a price scenario. */
  avgCheck?: number;
  /** Total guests over the measured window, for a price scenario. */
  totalGuests?: number;
}

/**
 * Price the counterfactual. Returns an UNPRICEABLE result rather than a guess
 * when the measurement cannot support it — a scenario the data cannot evaluate
 * must be declined, not estimated.
 */
export function priceScenario(s: Scenario, input: PricingInputs): ScenarioPrice {
  const { weekday, stats, horizonDays } = input;
  const cannot = (why: string): ScenarioPrice => ({
    headline: `The data cannot price this scenario: ${why}.`,
    deltaOverHorizon: 0, basis: [], alternative: null, unpriceable: true,
  });

  if (s.target.kind === 'weekday') {
    const day = s.target.label;
    const w = weekday.find(p => p.weekday === s.target.value);
    if (!w) return cannot(`there are not enough measured ${day}s to establish what one is worth`);

    const occurrences = horizonDays / 7;

    if (s.action === 'close' || s.action === 'cut_hours') {
      // Closing removes the day's takings. Cutting hours removes a part of them
      // that the data cannot size, so it is priced as an upper bound.
      const full = w.mean * occurrences;
      const delta = -full;
      const gapPerDay = stats.mean - w.mean;
      const alternative = gapPerDay > 0
        ? `Lifting ${day} to an average day is worth ${money(gapPerDay * occurrences)} over the same ${horizonDays} days — a swing of ${money(full + gapPerDay * occurrences)} against closing.`
        : `${day} already runs at or above an average day, so there is no gap to close and nothing to gain by removing it.`;
      return {
        headline: s.action === 'close'
          ? `Closing on ${day}s REMOVES ${money(full)} of revenue over the next ${horizonDays} days. This is a cost, not an opportunity.`
          : `Cutting ${day} hours removes up to ${money(full)} over the next ${horizonDays} days — the full day's takings is the ceiling; the data cannot size a partial cut.`,
        deltaOverHorizon: delta,
        basis: [
          `${day} averages ${money(w.mean)} across ${w.n} measured ${day}s (${w.index.toFixed(2)}x an average day).`,
          `${horizonDays} days contains about ${occurrences.toFixed(1)} ${day}s.`,
          `${money(w.mean)} x ${occurrences.toFixed(1)} = ${money(full)} removed.`,
          'Revenue only. No labour data exists for this window, so the saving from not opening CANNOT be computed and the net effect is unknown.',
        ],
        alternative,
        unpriceable: false,
      };
    }

    if (s.action === 'open') {
      const value = stats.mean * occurrences;
      return {
        headline: `Trading on ${day}s at an average day's rate would ADD about ${money(value)} over the next ${horizonDays} days.`,
        deltaOverHorizon: value,
        basis: [
          `An average day is ${money(stats.mean)}.`,
          `${horizonDays} days contains about ${occurrences.toFixed(1)} ${day}s.`,
          'Assumes a new trading day performs at the existing average, which a genuinely new day usually will not.',
        ],
        alternative: null,
        unpriceable: false,
      };
    }
    return cannot(`a ${s.action.replace('_', ' ')} scenario cannot be scoped to a single weekday from this data`);
  }

  if (s.target.kind === 'location') {
    const locs = input.locations;
    if (!locs?.labels.length) return cannot('no per-location measurement is available');
    const i = locs.labels.findIndex(l => l.toLowerCase() === s.target.value.toLowerCase());
    if (i < 0) return cannot(`"${s.target.value}" is not in the measured locations`);
    const v = locs.values[i];

    if (s.action === 'close') {
      const uplift = input.median !== undefined && input.median > v ? input.median - v : 0;
      return {
        headline: `Closing ${s.target.value} REMOVES ${money(v)} of measured revenue over the period analysed. This is a cost, not an opportunity.`,
        deltaOverHorizon: -v,
        basis: [
          `${s.target.value} took ${money(v)} over the measured window.`,
          'Revenue only. Rent, labour and overhead are NOT in this data, so whether the site is PROFITABLE cannot be determined here — and that, not revenue, is what a closure decision turns on.',
        ],
        alternative: uplift > 0
          ? `Lifting ${s.target.value} to the median location (${money(input.median!)}) is worth ${money(uplift)} over the same window.`
          : null,
        unpriceable: false,
      };
    }
    if (s.action === 'open') {
      return {
        headline: `Opening a site comparable to ${s.target.value} would add roughly ${money(v)} over a window like the one measured.`,
        deltaOverHorizon: v,
        basis: [`${s.target.value} took ${money(v)} over the measured window, used here as the comparable.`,
                'Assumes a new site ramps to an existing site\'s volume, which takes time this data cannot estimate.'],
        alternative: null,
        unpriceable: false,
      };
    }
    return cannot(`a ${s.action.replace('_', ' ')} scenario cannot be priced per location from this data`);
  }

  // Company-wide price moves: priceable only when unit economics were measured.
  if (s.action === 'raise_price' || s.action === 'discount') {
    const avg = input.avgCheck ?? 0;
    const guests = input.totalGuests ?? 0;
    if (avg <= 0 || guests <= 0) return cannot('average check and guest counts were not measured for this window');
    const pct = s.action === 'raise_price' ? 0.05 : -0.05;
    const perGuest = avg * pct;
    const daily = stats.n > 0 ? (perGuest * guests) / stats.n : 0;
    const over = daily * horizonDays;
    return {
      headline: `A 5% ${s.action === 'raise_price' ? 'price increase' : 'discount'} moves revenue by about ${over >= 0 ? '+' : '-'}${money(over)} over the next ${horizonDays} days IF guest counts do not react.`,
      deltaOverHorizon: over,
      basis: [
        `Average check is ${money(avg)} across ${Math.round(guests).toLocaleString('en-US')} measured guests.`,
        `5% of ${money(avg)} is ${money(perGuest)} per guest.`,
        'THE ASSUMPTION IS THE WHOLE ANSWER: this holds guest counts fixed. Price elasticity is not in this data, and a 5% rise that costs 5% of traffic is revenue-neutral and margin-positive, while a 5% discount that buys no traffic is a pure loss.',
      ],
      alternative: null,
      unpriceable: false,
    };
  }

  return cannot('the scenario names no weekday, location or priced lever this data can evaluate');
}

/**
 * The block that goes at the TOP of the fact sheet, above the opportunities.
 * Position is load-bearing: the model reads the proposal and its sign before it
 * reads anything that describes upside.
 */
export function scenarioBlock(s: Scenario, p: ScenarioPrice): string {
  const lines = [
    'SCENARIO UNDER EVALUATION (the user proposed this — they did NOT ask whether to do something else):',
    `- proposal: ${s.action.replace('_', ' ')} · ${s.target.kind} · ${s.target.label}`,
    `- effect on revenue: ${p.unpriceable ? 'CANNOT BE PRICED' : p.deltaOverHorizon >= 0 ? 'ADDS' : 'REMOVES'}`,
    `- ${p.headline}`,
  ];
  for (const b of p.basis) lines.push(`  · ${b}`);
  if (p.alternative) lines.push(`- better alternative to compare against: ${p.alternative}`);
  lines.push('- ANSWER THE SCENARIO. Say what it would cost or earn and whether it is a good idea. Do NOT open by recommending the proposed action unless the arithmetic above supports it.');
  return lines.join('\n');
}
