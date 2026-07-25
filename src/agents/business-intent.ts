// Intent classification — deterministic, no model call.
//
// The descriptive graph answers "what happened" and is locked to retrieved
// facts. The business graph answers "what should I do" and is allowed to project.
// Deciding which one runs must not itself cost a model round trip, and must not
// be a coin flip: it is a keyword decision over an explicit vocabulary, with
// descriptive intent as the default. A question that matches nothing prescriptive
// stays on the safe path.

export type Intent = 'descriptive' | 'prescriptive';

/** Phrases that mean the user wants advice, a forecast, or a decision. */
const PRESCRIPTIVE = [
  'what should i', 'what should we', 'should i', 'should we',
  'what if', 'what would happen', 'how do i', 'how do we', 'how can i', 'how can we',
  'will we', 'will i', 'are we going to', 'are we on track', 'on track',
  'forecast', 'project', 'projection', 'predict', 'prediction', 'expect to',
  'next week', 'next month', 'next quarter', 'next year', 'rest of the month',
  'target', 'goal', 'hit our', 'reach ', 'by when', 'how long until', 'when will',
  'recommend', 'recommendation', 'advice', 'suggest',
  'increase', 'improve', 'grow', 'reduce', 'cut costs', 'optimize', 'optimise',
  'worth it', 'better off', 'trade off', 'tradeoff', 'prioriti',
] as const;

/**
 * Phrases that pin a question to the past. Only used to flag ambiguity when a
 * prescriptive marker also appears ("what were sales last week and will we beat
 * it") — never to override, because the prescriptive half still needs answering.
 */
const DESCRIPTIVE = [
  'what was', 'what were', 'how much did', 'how many did', 'show me', 'list ',
  'yesterday', 'last week', 'last month', 'last quarter', 'so far',
  'top ', 'ranking', 'breakdown', 'compare',
] as const;

export interface IntentResult {
  intent: Intent;
  /** The phrases that decided it — shown in logs so a misroute is diagnosable. */
  matched: string[];
  /** False when both vocabularies fired: the caller may want a model tiebreak. */
  confident: boolean;
}

export function classifyIntent(question: string): IntentResult {
  const q = ` ${question.toLowerCase().replace(/\s+/g, ' ').trim()} `;
  const pres = PRESCRIPTIVE.filter(p => q.includes(p));
  const desc = DESCRIPTIVE.filter(p => q.includes(p));

  if (!pres.length) {
    // Default is the safe path. No model call, no ambiguity.
    return { intent: 'descriptive', matched: desc, confident: true };
  }
  return { intent: 'prescriptive', matched: pres, confident: desc.length === 0 };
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

  // Look back at least as far as we intend to project, so the projection is
  // never reaching further than the evidence supporting it by default.
  let lookbackDays = Math.max(30, horizonDays);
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

  return { metric, entity: null, lookbackDays, horizonDays, target, question };
}
