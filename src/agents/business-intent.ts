// Intent classification — deterministic, no model call.
//
// The descriptive graph answers "what happened" and is locked to retrieved
// facts. The business graph answers "what should I do" and is allowed to project.
// Deciding which one runs must not itself cost a model round trip, and must not
// be a coin flip: it is a keyword decision over an explicit vocabulary, with
// descriptive intent as the default. A question that matches nothing prescriptive
// stays on the safe path.

export type Intent = 'descriptive' | 'prescriptive';

/**
 * STRONG signals: the question FORM itself asks for advice, a decision or a
 * forecast. These route to the business graph regardless of anything else in the
 * sentence, because the prescriptive half still needs answering.
 *
 * Stems, not whole words — "increas" catches increase/increasing/increased, and
 * a real user wrote "how to crease revenue" whose only usable signal was "how to".
 */
const STRONG_PRESCRIPTIVE = [
  // decision and advice forms
  'what should i', 'what should we', 'should i', 'should we',
  'what can i do', 'what can we do', 'what do i do',
  'how to', 'how do i', 'how do we', 'how can i', 'how can we',
  'ways to', 'way to', 'best way', 'plan to', 'strategy', 'strategies',
  'recommend', 'advice', 'advise', 'suggest',
  // hypotheticals
  'what if', 'what would happen', 'worth it', 'better off', 'trade off', 'tradeoff',
  // forecast and target forms
  'forecast', 'projection', 'project ', 'predict', 'expect to',
  'will we', 'will i', 'are we going to', 'on track',
  'by when', 'how long until', 'when will', 'hit our', 'hit \$',
  'next week', 'next month', 'next quarter', 'next year', 'rest of the month',
  'target', 'goal', 'prioriti',
] as const;

/**
 * WEAK signals: an intent verb with no question form around it. "increase" alone
 * appears in "what was our increase last month", which is a lookup. These only
 * decide when nothing pins the question to the past.
 */
const WEAK_PRESCRIPTIVE = [
  'increas', 'improv', 'grow', 'reduc', 'optimi', 'optimis',
  'boost', 'raise', 'lift', 'drive more', 'cut cost', 'more revenue', 'reach ',
] as const;

/**
 * Phrases that pin a question to the past. These outrank a WEAK intent verb but
 * never a STRONG question form — "what were sales last week and will we beat it"
 * still has a prescriptive half that needs answering.
 */
const DESCRIPTIVE = [
  'what was', 'what were', 'how much did', 'how many did', 'show me', 'list ',
  'yesterday', 'last week', 'last month', 'last quarter', 'so far',
  'top ', 'ranking', 'breakdown', 'compare',
] as const;

export interface IntentResult {
  /** The keyword verdict. When ambiguous this is a PROPOSAL, not a decision. */
  intent: Intent;
  /** The phrases that decided it — shown in logs so a misroute is diagnosable. */
  matched: string[];
  /**
   * True when the keywords cannot settle it, which is the ONLY case that earns a
   * model call. Three ways to get here: nothing matched at all (no evidence in
   * either direction — the exact hole that sent "How to crease revenue?" down the
   * descriptive path before 'how to' was in the vocabulary), a question form and a
   * past-tense marker both fired, or only a bare intent verb fired.
   */
  ambiguous: boolean;
  confident: boolean;
}

export function classifyIntent(question: string): IntentResult {
  const q = ` ${question.toLowerCase().replace(/\s+/g, ' ').trim()} `;
  const strong = STRONG_PRESCRIPTIVE.filter(p => q.includes(p));
  const weak = WEAK_PRESCRIPTIVE.filter(p => q.includes(p));
  const desc = DESCRIPTIVE.filter(p => q.includes(p));

  // A question form that asks for advice or a forecast always routes to the
  // business graph, even alongside a backward-looking clause: "what were sales
  // last week and will we beat it" still needs the second half answered. When a
  // past marker also fired the verdict stands but is flagged for arbitration.
  if (strong.length) {
    const ambiguous = desc.length > 0;
    return { intent: 'prescriptive', matched: strong, ambiguous, confident: !ambiguous };
  }

  // A bare intent verb with nothing pinning the question to the past: propose
  // prescriptive, but let a model settle it.
  if (weak.length && !desc.length) {
    return { intent: 'prescriptive', matched: weak, ambiguous: true, confident: false };
  }

  // A past marker present (with or without a weak verb) is a confident lookup.
  if (desc.length) {
    return { intent: 'descriptive', matched: desc, ambiguous: false, confident: true };
  }

  // NOTHING matched. There is no evidence either way, so this is the ambiguous
  // case rather than a confident lookup — treating it as confidently descriptive
  // is precisely how a real forecast request got answered with a lookup.
  return { intent: 'descriptive', matched: [], ambiguous: true, confident: false };
}

/** Locations the warehouse knows about, for entity extraction in BUILD. */
export const KNOWN_ENTITIES = [
  'Bird Road', 'Coral Way', 'Kendall', 'Quail Roost', 'Pinecrest', 'Sunset',
  'Flagler', 'Miami Beach', 'N Miami Beach', 'Miramar', 'Hollywood',
  'Hallandale', 'Ft Lauderdale', 'Islamorada', 'Tampa',
] as const;

/**
 * Longest match wins, so "N Miami Beach" is not mistaken for "Miami Beach".
 * Exported and pure so the entity list can be swapped without touching BUILD.
 */
export function extractEntity(question: string, entities: readonly string[] = KNOWN_ENTITIES): string | null {
  const q = question.toLowerCase();
  const hits = entities.filter(e => q.includes(e.toLowerCase()));
  if (!hits.length) return null;
  return hits.reduce((longest, e) => (e.length > longest.length ? e : longest));
}

// ─── hypothesis framing (the BUILD stage's target shape) ──────────────────────

export interface Hypothesis {
  /** What is being measured, in the user's words. */
  metric: string;
  /** Which entity the question is about, if any (a location, an item). */
  entity: string | null;
  /** Lookback in days for the MEASURE stage. */
  lookbackDays: number;
  /** How many periods forward the user is asking about. */
  horizonDays: number;
  /** A numeric target, when the question names one. */
  target: number | null;
  /** Verbatim question, kept so RECOMMEND can answer what was actually asked. */
  question: string;
}

/** Ask for everything; the tool returns whatever the warehouse actually holds. */
export const MAX_LOOKBACK = 365;

const PERIOD_DAYS: Array<[RegExp, number]> = [
  [/\bnext year\b|\bnext 12 months\b/, 365],
  [/\bnext quarter\b|\bnext 3 months\b/, 90],
  [/\bnext month\b|\bnext 30 days\b/, 30],
  [/\brest of the month\b/, 15],
  [/\bnext (?:two|2) weeks?\b/, 14],
  [/\bnext week\b|\bnext 7 days\b/, 7],
  [/\btomorrow\b/, 1],
];

const LOOKBACK_DAYS: Array<[RegExp, number]> = [
  [/\blast year\b|\bpast year\b|\b12 months\b/, 365],
  [/\blast quarter\b|\bpast quarter\b|\b3 months\b/, 90],
  [/\blast month\b|\bpast month\b|\b30 days\b/, 30],
  [/\blast (?:two|2) weeks?\b/, 14],
  [/\blast week\b|\bpast week\b|\bthis week\b|\b7 days\b/, 7],
];

/**
 * Extract the hypothesis deterministically. A model may refine this later, but
 * the defaults must be sane on their own: a horizon and a lookback that are
 * guessed silently are how a "next month" question quietly gets answered with
 * seven days of data.
 */
export function frameHypothesis(question: string): Hypothesis {
  const q = question.toLowerCase();

  let horizonDays = 30;                        // "what should I do" implies a month
  for (const [re, days] of PERIOD_DAYS) if (re.test(q)) { horizonDays = days; break; }

  // Default to ALL available history rather than a round number. Measured on the
  // live warehouse: a 30-day request returned 28 periods and self-reported LOW
  // confidence, while a 365-day request returned every row it had (43) in the
  // same 217ms and reported HIGH confidence with a tighter band. Asking for less
  // than everything costs accuracy and buys nothing.
  let lookbackDays = MAX_LOOKBACK;
  // An explicit period in the question narrows it, but never below the horizon.
  for (const [re, days] of LOOKBACK_DAYS) if (re.test(q)) { lookbackDays = Math.max(days, horizonDays); break; }

  // A target like "$50,000" or "50k" or "500 units".
  let target: number | null = null;
  const money = q.match(/\$\s?([\d,]+(?:\.\d+)?)\s*(k|m)?/);
  const bare = q.match(/\b([\d,]{3,}(?:\.\d+)?)\s*(k|m)?\b/);
  const m = money ?? bare;
  if (m) {
    let n = Number(m[1].replace(/,/g, ''));
    if (m[2] === 'k') n *= 1_000;
    if (m[2] === 'm') n *= 1_000_000;
    if (Number.isFinite(n) && n > 0) target = n;
  }

  const METRICS: Array<[RegExp, string]> = [
    [/revenue|sales|takings/, 'revenue'],
    [/orders?|tickets?|covers?/, 'orders'],
    [/labor|labour|staff cost/, 'labor cost'],
    [/average check|avg check|ticket size/, 'average check'],
    [/tips?/, 'tips'],
    [/units?|quantity|qty/, 'units sold'],
  ];
  let metric = 'revenue';
  for (const [re, name] of METRICS) if (re.test(q)) { metric = name; break; }

  return { metric, entity: extractEntity(question), lookbackDays, horizonDays, target, question };
}
