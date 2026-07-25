// What this warehouse CANNOT answer, stated deterministically.
//
// WHY THIS EXISTS
//   Asked "what is our labor cost percentage?", the system correctly said it had
//   no reliable figure — and then invented the reason, citing a "DQ-02 failure in
//   the cash-equation internal balance" and a "DQ-12 OverShort distribution skew".
//   The real reason is dull and factual: R365 stopped carrying labour on
//   2022-02-13. The model reached for the data-quality tool because that was the
//   only material in front of it that sounded like an explanation.
//
//   The business graph already had this fact, in its DATA LIMITS block. The
//   descriptive graph did not, so the same question got a fabricated rationale
//   purely as a function of which path it happened to route down. A limit of the
//   data is a property of the WAREHOUSE, not of a graph, so it lives here and
//   both graphs read it.
//
// THE RULE: a missing capability must be stated as a fact about the data, with
// its date, and never reasoned about from whatever tool output is nearby.

/** First date any R365 daily summary exists. Nothing before this is answerable. */
export const HISTORY_START_ISO = '2020-05-01';

/**
 * Last date R365 carried laborCost / laborPct. After this the column is present
 * but empty, which is worse than absent: a naive average over it reads as zero.
 */
export const LABOR_CUTOFF_ISO = '2022-02-13';

export interface DataLimit {
  /** Stable id so a test can assert a specific limit fired. */
  id: 'labor' | 'history' | 'margin';
  /** The sentence to put in front of the model, verbatim. */
  text: string;
  /** The same fact written for the operator, used when we answer without a model. */
  userText: string;
}

const LABOR_LIMIT: DataLimit = {
  id: 'labor',
  text: `LABOUR DATA STOPS ON ${LABOR_CUTOFF_ISO}. R365 carries no labour cost, labour hours or labour percentage after that date, so labour %, margin, profit and contribution CANNOT be computed for any recent window. State this date as the reason. Do NOT attribute the gap to data-quality test failures, cash reconciliation, or anything else — it is a missing feed, nothing more. Revenue is not profit.`,
  userText: `Labour data stopped landing on ${LABOR_CUTOFF_ISO}, so I cannot give you a labour percentage for any recent period. That feed needs restoring before any profitability question is answerable.`,
};

const MARGIN_LIMIT: DataLimit = {
  id: 'margin',
  text: `COST OF GOODS, RENT AND OVERHEAD ARE NOT IN THIS WAREHOUSE AT ALL. Gross margin, net margin, EBITDA and unit profitability cannot be computed from any table here, at any date. Say so plainly rather than substituting a revenue figure.`,
  userText: 'Cost of goods, rent and overhead are not in this warehouse at all, so margin and profit cannot be computed here at any date. I can give you revenue, guests and average check.',
};

const HISTORY_LIMIT: DataLimit = {
  id: 'history',
  text: `HISTORY STARTS ${HISTORY_START_ISO}. There is no data of any kind before that date, so a question about an earlier period has no answer here. Say the start date rather than saying only that you could not find it.`,
  userText: `History starts ${HISTORY_START_ISO}. There is nothing before that date, so I cannot answer for an earlier period.`,
};

const LABOR_WORDS = /\blabou?r\b|\bstaff cost|\bwage|\bpayroll|\bhours? (?:cost|worked)|\bsplh\b/i;
const MARGIN_WORDS = /\bmargin|\bprofit|\bprofitab|\bcontribution|\bebitda|\bcogs\b|\bcost of goods|\bfood cost|\bnet income|\bbottom line\b/i;

/**
 * Which limits bear on THIS question. Returns [] for a question none of them
 * touch, so the common case costs nothing and adds no prompt noise.
 *
 * `now` is injected rather than read from the clock, so this stays pure and the
 * year check is testable.
 */
export function dataLimits(question: string, now: Date = new Date()): DataLimit[] {
  const out: DataLimit[] = [];
  const q = question.toLowerCase();

  if (LABOR_WORDS.test(q)) out.push(LABOR_LIMIT);
  if (MARGIN_WORDS.test(q)) {
    // Margin questions also need the labour fact: labour is the largest missing
    // input, and saying only "no COGS" implies labour is available.
    if (!out.some(l => l.id === 'labor')) out.push(LABOR_LIMIT);
    out.push(MARGIN_LIMIT);
  }

  // A named year before the warehouse starts. Bounded to plausible years so an
  // order total like "2019 units" does not trip it.
  const startYear = Number(HISTORY_START_ISO.slice(0, 4));
  const years = [...q.matchAll(/\b(19\d{2}|20[0-3]\d)\b/g)].map(m => Number(m[1]));
  const thisYear = now.getUTCFullYear();
  if (years.some(y => y < startYear && y <= thisYear)) out.push(HISTORY_LIMIT);

  return out;
}

/**
 * Render for a system prompt. Empty string when nothing applies, so callers can
 * concatenate unconditionally.
 */
export function dataLimitsBlock(question: string, now: Date = new Date()): string {
  const limits = dataLimits(question, now);
  if (!limits.length) return '';
  return ['DATA LIMITS — these are facts about the warehouse and OVERRIDE anything the tool results seem to suggest:',
    ...limits.map(l => `- ${l.text}`)].join('\n');
}
