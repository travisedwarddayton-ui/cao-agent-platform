// Business graph — Build, Measure, Learn, Project.
//
// The descriptive graph (agent-graph.ts) answers "what happened" and is locked to
// figures that appear verbatim in retrieved rows. That lock is correct there and
// useless here: a prescriptive question needs averages, rates, shares and
// forward estimates, none of which exist in the data. So this is a SEPARATE
// graph with different rules.
//
//   START → classify ─(descriptive)─────────────────────────────→ END
//                    └─(prescriptive)→ build → measure → learn → project → recommend → END
//
// THE DIVISION OF LABOUR IS THE WHOLE DESIGN
//   classify, build, measure, learn and project make ZERO model calls. Routing is
//   a keyword decision, framing is a parse, measuring goes through the existing
//   tool layer, and every statistic and projection is arithmetic from
//   business-stats.ts. Only recommend calls a model, and it is handed the
//   computed numbers and forbidden to produce new ones.
//
//   Consequence: every figure a user sees is either a retrieved row, arithmetic
//   over retrieved rows, or a labelled projection with its method and range
//   attached. There is no fourth category, and no path by which a model invents
//   a number.
//
// A PROJECTION IS NEVER AN ACTUAL. project() refuses below MIN_OBSERVATIONS
// rather than extrapolating, always returns a range, always states assumptions,
// and downgrades its own confidence when the horizon outruns the history. The
// recommend prompt is required to keep projections labelled as such.

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import Anthropic from '@anthropic-ai/sdk';
import type { AgentConfig } from '@jackchen_me/open-multi-agent';
import { executeTool } from './tools.js';
import { isLocalModel, localChat } from './local-llm.js';
import { classifyIntent, frameHypothesis, KNOWN_ENTITIES, type Hypothesis, type Intent } from './business-intent.js';
import { parseScenario, priceScenario, scenarioBlock, type Scenario, type ScenarioPrice } from './scenario.js';
import { dataLimits } from './data-limits.js';
// The tool layer returns WRAPPED results ({trend:[...]}, {ranking:[...]}), never
// bare arrays. rowsOf already knows every wrapper the warehouse tools use, so it
// is reused here rather than reimplemented — assuming a bare array is what made
// this stage silently measure zero periods against live data.
import { rowsOf, toNumber } from './chart-spec.js';
import {
  summaryStats, leastSquares, growthRate, concentration, weekdaySeasonality,
  outliers, project, periodsToTarget, weekdayOpportunities, laggards, decomposeByWeekday,
  type SummaryStats, type Trend, type Concentration, type WeekdayProfile,
  type Outlier, type Projection, type ProjectionRefusal,
  type WeekdayOpportunity, type LaggardOpportunity, type Decomposition,
} from './business-stats.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

/** Number of days of history to pull per lookback day requested, capped. */
const MAX_LOOKBACK_DAYS = 365;
/**
 * Hard ceiling on a single MEASURE tool call.
 *
 * Without this the graph inherits the tool layer's worst case: a wide-range
 * aggregate that takes minutes (or a fallback path that sweeps a live API)
 * hangs every stage behind it, and the caller waits forever with no output.
 * A measurement that misses this deadline is treated as missing data, which
 * PROJECT already knows how to refuse on.
 */
const MEASURE_TIMEOUT_MS = Number(process.env.BUSINESS_MEASURE_TIMEOUT_MS || 45_000);

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms}ms`)), ms);
    p.then(v => { clearTimeout(timer); resolve(v); },
           e => { clearTimeout(timer); reject(e); });
  });
}

interface Series { labels: string[]; values: number[]; dates: unknown[] }
interface CrossSection { labels: string[]; values: number[] }

interface Learned {
  stats: SummaryStats;
  trend: Trend;
  growthPct: number;
  concentration: Concentration | null;
  weekday: WeekdayProfile[];
  outliers: Outlier[];
  /** Where the headroom is, with the value of closing each gap. */
  weekdayGaps: WeekdayOpportunity[];
  /** Traffic versus ticket per weekday — the diagnosis behind the gap. */
  decomposition: Decomposition[];
  locationGaps: { median: number; laggards: LaggardOpportunity[]; totalUplift: number };
}

const BusinessState = Annotation.Root({
  question:     Annotation<string>(),
  model:        Annotation<string>(),
  systemPrompt: Annotation<string>(),
  userId:       Annotation<string | undefined>(),
  userName:     Annotation<string | undefined>(),
  // produced
  /** Bypass the keyword classifier — the caller has already decided. */
  forceIntent:  Annotation<boolean>(),
  intent:       Annotation<Intent>(),
  intentMatched: Annotation<string[]>(),
  hypothesis:   Annotation<Hypothesis | null>(),
  series:       Annotation<Series | null>(),
  crossSection: Annotation<CrossSection | null>(),
  items:        Annotation<CrossSection | null>(),
  /** Measurements that timed out or errored — disclosed in the answer. */
  measureFailures: Annotation<string[]>(),
  /** Entity scoping disclosure, when the question named a location. */
  entityNote: Annotation<string | null>(),
  /** Which source the series came from, and over what span. Always disclosed. */
  sourceNote:   Annotation<string>(),
  /** Guest counts per period, so revenue can be split into traffic and ticket. */
  guests:       Annotation<number[]>(),
  avgCheck:     Annotation<number>(),
  overShortTotal: Annotation<number>(),
  /** False for any recent window: R365 stopped carrying labour on 2022-02-13. */
  laborAvailable: Annotation<boolean>(),
  learned:      Annotation<Learned | null>(),
  /** A counterfactual the user proposed, when they proposed one. */
  scenario:     Annotation<Scenario | null>(),
  /** That counterfactual priced, WITH ITS SIGN. */
  scenarioPrice: Annotation<ScenarioPrice | null>(),
  projection:   Annotation<Projection | ProjectionRefusal | null>(),
  answer:       Annotation<string>(),
  /** Everything the answer rests on, for logging and for the caller to render. */
  facts:        Annotation<Record<string, unknown>>(),
});
type State = typeof BusinessState.State;

// ─── node: classify — keywords first, a model ONLY when they are ambiguous ────
const ARBITER_SYSTEM = [
  'Classify a business question as DESCRIPTIVE or PRESCRIPTIVE.',
  'DESCRIPTIVE = asking what happened, a lookup or a report of past figures.',
  'PRESCRIPTIVE = asking for advice, a decision, a forecast, or whether a target will be met.',
  'Answer with exactly one word: DESCRIPTIVE or PRESCRIPTIVE.',
].join('\n');

async function classifyNode(state: State): Promise<Partial<State>> {
  // An explicit override (the /forecast command) skips the vocabulary entirely.
  // Forcing at the caller alone would not work: this node is where the graph
  // decides whether to run BMLP at all.
  if (state.forceIntent) {
    console.log('[business] intent=prescriptive (forced by caller)');
    return { intent: 'prescriptive', intentMatched: ['forced'] };
  }

  const r = classifyIntent(state.question);
  if (!r.ambiguous) {
    console.log(`[business] intent=${r.intent} matched=[${r.matched.slice(0, 3).join(', ')}]`);
    return { intent: r.intent, intentMatched: r.matched };
  }

  // Ambiguous: the keywords have no verdict, or two verdicts. This is the only
  // path that spends a model call, and it is a cheap one — one word out.
  // Failure falls back to the keyword proposal rather than blocking the answer.
  try {
    const t0 = Date.now();
    const raw = isLocalModel(state.model)
      ? await localChat({ model: state.model, system: ARBITER_SYSTEM, messages: [{ role: 'user', content: state.question }], maxTokens: 6, temperature: 0 })
      : (await anthropic.messages.create({ model: state.model, max_tokens: 6, temperature: 0, system: ARBITER_SYSTEM, messages: [{ role: 'user', content: state.question }] }))
          .content.filter(b => b.type === 'text').map((b: any) => b.text).join('');
    const verdict: Intent = /prescriptive/i.test(raw) ? 'prescriptive' : 'descriptive';
    console.log(`[business] intent=${verdict} (arbitrated in ${Date.now() - t0}ms; keywords were ambiguous, proposed ${r.intent}) matched=[${r.matched.slice(0, 3).join(', ')}]`);
    return { intent: verdict, intentMatched: [...r.matched, 'arbitrated'] };
  } catch (err: any) {
    console.warn(`[business] arbitration failed (${err.message}) — falling back to the keyword proposal ${r.intent}`);
    return { intent: r.intent, intentMatched: r.matched };
  }
}

// ─── node: build — frame the hypothesis, no model call ────────────────────────
function buildNode(state: State): Partial<State> {
  const h = frameHypothesis(state.question);
  console.log(`[business] hypothesis metric=${h.metric} lookback=${h.lookbackDays}d horizon=${h.horizonDays}d target=${h.target ?? 'none'}`);
  return { hypothesis: h };
}

// ─── node: measure — real tools, so grounding is inherited ────────────────────
function ymd(d: Date): number { return Number(d.toISOString().slice(0, 10).replace(/-/g, '')); }

/** ISO yyyy-mm-dd, which is how R365 stores its dates. */
function iso(d: Date): string { return d.toISOString().slice(0, 10); }

/**
 * R365 daily history, aggregated company-wide.
 *
 * This is the deep source: 2,276 distinct dates from 2020-05-01, versus 43 days
 * of Toast orders. Forecasting off the 43-day window was self-reporting LOW
 * confidence and could not see monthly or annual seasonality at all.
 *
 * INCOMPLETE DAYS ARE DROPPED. Ingest lands location by location, so the most
 * recent date routinely has 2 of 17 locations reporting — a real $56k day looks
 * like $5.8k. Averaging that in would bias every statistic and drag the
 * projection down. A day is kept only when at least 80% of the modal location
 * count reported.
 */
async function r365Series(startIso: string, endIso: string, metric: string): Promise<{
  series: Series; crossSection: CrossSection | null; span: string; droppedDays: number;
  guests: number[]; avgCheck: number; overShortTotal: number; laborAvailable: boolean;
} | null> {
  const { getR365RowsInRange } = await import('../r365/store.js');
  const rows = await getR365RowsInRange(startIso, endIso);
  if (!rows?.length) return null;

  const field = metric === 'labor cost' ? 'laborCost' : metric === 'orders' ? 'guestCount' : 'netSales';

  const byDate = new Map<string, { total: number; guests: number; locations: Set<string> }>();
  const byLocation = new Map<string, number>();
  let overShortTotal = 0;
  let laborRows = 0;
  for (const r of rows as any[]) {
    const date = String(r.date ?? '').slice(0, 10);
    const v = Number(r[field]);
    if (Number(r.laborCost) > 0) laborRows++;
    overShortTotal += Number(r.overShort) || 0;
    if (!date || !Number.isFinite(v)) continue;
    if (!byDate.has(date)) byDate.set(date, { total: 0, guests: 0, locations: new Set() });
    const d = byDate.get(date)!;
    d.total += v;
    d.guests += Number(r.guestCount) || 0;
    if (r.location) d.locations.add(String(r.location));
    if (r.location) byLocation.set(String(r.location), (byLocation.get(String(r.location)) ?? 0) + v);
  }
  if (!byDate.size) return null;

  // Modal location count across the window is the expectation for a complete day.
  const counts = [...byDate.values()].map(d => d.locations.size).sort((a, b) => a - b);
  const modal = counts[Math.floor(counts.length / 2)] || 1;
  const threshold = Math.max(1, Math.floor(modal * 0.8));

  const kept = [...byDate.entries()]
    .filter(([, d]) => d.locations.size >= threshold)
    .sort(([a], [b]) => a.localeCompare(b));
  const droppedDays = byDate.size - kept.length;
  if (kept.length < 2) return null;

  const guests = kept.map(([, d]) => d.guests);
  const revTotal = kept.reduce((sum, [, d]) => sum + d.total, 0);
  const gstTotal = guests.reduce((sum, g) => sum + g, 0);

  return {
    guests,
    avgCheck: gstTotal > 0 ? revTotal / gstTotal : 0,
    overShortTotal,
    // R365 stopped carrying labour on 2022-02-13, so margin cannot be computed
    // for any recent window. Reported so the answer can say so rather than imply
    // a margin analysis it has no data for.
    laborAvailable: laborRows > 0,
    series: {
      labels: kept.map(([date]) => date),
      values: kept.map(([, d]) => d.total),
      dates: kept.map(([date]) => Number(date.replace(/-/g, ''))),
    },
    crossSection: byLocation.size
      ? { labels: [...byLocation.keys()], values: [...byLocation.values()] }
      : null,
    span: `${kept[0][0]} .. ${kept[kept.length - 1][0]}`,
    droppedDays,
  };
}

async function measureNode(state: State): Promise<Partial<State>> {
  const h = state.hypothesis!;
  const end = new Date();
  const start = new Date(end);
  start.setDate(start.getDate() - Math.min(MAX_LOOKBACK_DAYS, h.lookbackDays));
  const range = { startDate: ymd(start), endDate: ymd(end) };

  // Prefer the deep source. Toast remains the fallback: 163k orders but only 43
  // distinct days, which cannot support confidence or seasonality.
  let sourceNote = '';
  try {
    const r365 = await withTimeout(r365Series(iso(start), iso(end), h.metric), MEASURE_TIMEOUT_MS, 'r365 daily series');
    if (r365) {
      sourceNote = `R365 daily history, ${r365.series.values.length} complete days (${r365.span})${r365.droppedDays ? `; ${r365.droppedDays} partial-ingest day(s) excluded` : ''}`;
      console.log(`[business] measured ${r365.series.values.length} days from R365 (${r365.span}), dropped ${r365.droppedDays} incomplete`);
      return {
        series: r365.series,
        crossSection: r365.crossSection,
        items: null,
        measureFailures: [],
        entityNote: null,
        sourceNote,
        guests: r365.guests,
        avgCheck: r365.avgCheck,
        overShortTotal: r365.overShortTotal,
        laborAvailable: r365.laborAvailable,
      };
    }
    console.warn('[business] R365 returned nothing — falling back to Toast');
  } catch (err: any) {
    console.warn(`[business] R365 series unavailable (${err.message}) — falling back to Toast`);
  }

  // A time series for the trend and the projection; a cross-section for
  // concentration. Both come from tools the descriptive graph already uses.
  // Both measurements are independent and neither is allowed to stall the graph.
  // allSettled + a per-call deadline means a slow or broken tool degrades this
  // stage instead of hanging every stage after it.
  const measured = await Promise.allSettled([
    withTimeout(executeTool('get_revenue_trend', range, state.userId, state.userName), MEASURE_TIMEOUT_MS, 'get_revenue_trend'),
    withTimeout(executeTool('get_location_ranking', range, state.userId, state.userName), MEASURE_TIMEOUT_MS, 'get_location_ranking'),
    // Top items so a recommendation can name a product rather than a category.
    withTimeout(executeTool('get_top_items', { ...range, limit: 10 }, state.userId, state.userName), MEASURE_TIMEOUT_MS, 'get_top_items'),
  ]);
  const unwrap = (r: PromiseSettledResult<unknown>, label: string): Record<string, unknown>[] => {
    if (r.status === 'fulfilled') return rowsOf(r.value);
    console.warn(`[business] ${label} unavailable: ${r.reason?.message ?? r.reason}`);
    return [];
  };
  const trendRows = unwrap(measured[0], 'get_revenue_trend');
  const rankRows  = unwrap(measured[1], 'get_location_ranking');
  const itemRows  = unwrap(measured[2], 'get_top_items');
  const measureFailures = measured
    .map((r, i) => r.status === 'rejected' ? ['revenue trend', 'location ranking', 'top items'][i] : null)
    .filter(Boolean) as string[];

  const rows = trendRows;
  const num = toNumber;   // handles Neo4j {low,high} integers
  const measureKey = h.metric === 'orders' ? 'orders' : 'revenue';
  const series: Series = {
    labels: rows.map((r: any) => String(r.date ?? '')),
    values: rows.map((r: any) => num(r[measureKey] ?? r.revenue)).filter(Number.isFinite),
    dates: rows.map((r: any) => r.date),
  };

  const ranks = rankRows;
  // An entity-scoped question ("how to grow Kendall") can be MEASURED per
  // location from the ranking, but there is no per-location daily series tool, so
  // the projection below is unavoidably company-wide. Disclose that rather than
  // silently answering a different question than the one asked.
  let entityNote: string | null = null;
  if (h.entity) {
    const row = ranks.find((r: any) => String(r.location ?? r.name ?? '').toLowerCase() === h.entity!.toLowerCase());
    const companyTotal = ranks.reduce((sum: number, r: any) => sum + (toNumber((r as any).totalRevenue ?? (r as any).revenue) || 0), 0);
    if (row) {
      const v = toNumber((row as any).totalRevenue ?? (row as any).revenue);
      const share = companyTotal > 0 ? (v / companyTotal) * 100 : 0;
      entityNote = `${h.entity} measured $${Math.round(v).toLocaleString('en-US')} over ${h.lookbackDays} days (${share.toFixed(1)}% of the company). NOTE: no per-location daily series exists, so the trend and projection below are COMPANY-WIDE, not ${h.entity} alone. Say so.`;
    } else {
      entityNote = `The question names "${h.entity}" but it is not in the measured locations. Say that you could not scope to it, and answer company-wide.`;
    }
    console.log(`[business] entity=${h.entity} ${row ? 'resolved' : 'NOT FOUND'} (series remains company-wide)`);
  }
  const crossSection: CrossSection | null = ranks.length
    ? {
        labels: ranks.map((r: any) => String(r.location ?? r.name ?? '')),
        values: ranks.map((r: any) => num(r.totalRevenue ?? r.revenue)).filter(Number.isFinite),
      }
    : null;

  console.log(`[business] measured ${series.values.length} periods, ${crossSection?.values.length ?? 0} entities over ${h.lookbackDays}d${measureFailures.length ? ` (unavailable: ${measureFailures.join(', ')})` : ''}`);
  const items: CrossSection | null = itemRows.length
    ? {
        labels: itemRows.map((r: any) => String(r.item ?? r.name ?? '')),
        values: itemRows.map((r: any) => toNumber(r.totalRevenue ?? r.revenue ?? r.totalQty ?? r.qty)).filter(Number.isFinite),
      }
    : null;

  return { series, crossSection, items, measureFailures, entityNote, sourceNote: `Toast orders, ${series.values.length} days (fallback source)`, guests: [], avgCheck: 0, overShortTotal: 0, laborAvailable: false };
}

// ─── node: learn — arithmetic only, no model call ─────────────────────────────
function learnNode(state: State): Partial<State> {
  const s = state.series!;
  const learned: Learned = {
    stats: summaryStats(s.values),
    trend: leastSquares(s.values),
    growthPct: growthRate(s.values),
    concentration: state.crossSection ? concentration(state.crossSection.values) : null,
    weekday: weekdaySeasonality(s.dates, s.values),
    outliers: outliers(s.labels, s.values, 2).slice(0, 3),
    weekdayGaps: [],
    decomposition: state.guests?.length ? decomposeByWeekday(s.dates, s.values, state.guests) : [],
    locationGaps: { median: 0, laggards: [], totalUplift: 0 },
  };
  learned.weekdayGaps = weekdayOpportunities(learned.weekday, learned.stats.mean, state.hypothesis!.horizonDays);
  learned.locationGaps = state.crossSection
    ? laggards(state.crossSection.labels, state.crossSection.values, 3)
    : { median: 0, laggards: [], totalUplift: 0 };
  console.log(`[business] learned trend=${learned.trend.direction} (r2=${learned.trend.r2.toFixed(2)}) cv=${learned.stats.cv.toFixed(2)} outliers=${learned.outliers.length}`);
  return { learned };
}

// ─── node: evaluate_scenario — price the counterfactual, no model call ────────
//
// Runs between LEARN and PROJECT because it needs the weekday profile and the
// summary statistics, and PROJECT does not depend on it.
//
// Most questions carry no scenario and this node is a no-op. When one IS present
// it is the most important thing in the fact sheet, because without it a proposal
// to REMOVE something gets read against an opportunities block that only knows
// how to describe ADDING something — which is how "what if I close on Mondays?"
// came back as "Close on Mondays."
function scenarioNode(state: State): Partial<State> {
  const s = parseScenario(state.question, KNOWN_ENTITIES);
  if (!s) return { scenario: null, scenarioPrice: null };

  const l = state.learned!;
  const price = priceScenario(s, {
    weekday: l.weekday,
    stats: l.stats,
    horizonDays: state.hypothesis!.horizonDays,
    locations: state.crossSection ?? undefined,
    median: l.locationGaps.median || undefined,
    laggards: l.locationGaps.laggards,
    avgCheck: state.avgCheck,
    totalGuests: (state.guests || []).reduce((a, b) => a + b, 0),
  });
  console.log(`[business] scenario ${s.action} on ${s.target.kind}=${s.target.value} → ${price.unpriceable ? 'UNPRICEABLE' : `${price.deltaOverHorizon >= 0 ? '+' : ''}${Math.round(price.deltaOverHorizon)}`}`);
  return { scenario: s, scenarioPrice: price };
}

// ─── node: project — arithmetic only, refuses when unsupported ────────────────
function projectNode(state: State): Partial<State> {
  const s = state.series!;
  const h = state.hypothesis!;
  const p = project(s.labels, s.values, s.dates, h.horizonDays);
  console.log(p.ok
    ? `[business] projection method=${p.method} horizon=${p.horizon} confidence=${p.confidence}`
    : `[business] projection REFUSED: ${p.reason}`);
  return { projection: p };
}

// ─── node: recommend — the only model call in the graph ───────────────────────
const RECOMMEND_RULES = [
  'You are a financial analyst reporting to the operator of a 17-location bakery and cafe group. Write the way an analyst writes to a principal: the conclusion, the numbers that force it, and what you cannot see.',
  '',
  'You are given COMPUTED STATISTICS and, sometimes, a PROJECTION. These are the only quantities you may state.',
  '',
  'HOW TO REASON:',
  'a. Revenue is traffic times ticket. Before recommending anything, say which one moved. A day that is down on guests is a demand problem; a day that is down on average check is a mix or merchandising problem. They do not have the same fix, and saying "sales are down" without splitting them is not analysis.',
  'b. Rank by money, not by percentage. A 20% gap on a small base can be worth less than a 4% gap on a large one; the OPPORTUNITIES block is already priced, so use those figures.',
  'c. Compare to the median, not the mean, when judging a location. One large site pulls the mean up and makes healthy sites look like failures.',
  'd. Separate a trend from a level. A flat trend with a large weekday spread is a scheduling and demand-shaping question, not a growth question.',
  '',
  'HARD RULES:',
  '1. Never state a number that is not in the material below. Do not re-derive, re-round or re-scale anything.',
  '2. A projection is not an actual. When you cite a projected figure, say it is a projection, give its range, and name the method in plain words.',
  '3. If the projection was refused, say plainly that there is not enough history to project, and answer only from the measured statistics.',
  '4. Never state or imply a margin, profit, contribution or labour figure unless labour data is present in the material. It is usually absent, and revenue is not profit. If asked about profitability, say which data is missing.',
  '5. Lead with the ANSWER TO THE QUESTION ASKED. For an advice question that is your recommendation. For a WHAT-IF it is your verdict on the proposed action — what it costs or earns, and whether it is worth doing. Then the two or three numbers that force it. No preamble, no restating the question.',
  '6. Name a SPECIFIC lever from the OPPORTUNITIES block and quote what closing that gap is worth. Never point at a segment that is already above average — the weakest weekday and the below-median locations are where the money is.',
  '7. Be concrete: name the weekday, the location or the item, and attach its number. "Focus on weekends" is not advice. "Monday runs 22% below an average day on traffic, not ticket, worth $53,256 over the month" is.',
  '8. Close with the one assumption or data limitation that would most change your answer if it were wrong.',
  '9. Plain sentences only. Never emit a code block, JSON, markdown table or chart markup — the chart is rendered and sent separately as an image.',
  '10. WHEN A "SCENARIO UNDER EVALUATION" BLOCK IS PRESENT the user has proposed a specific action and is asking what it would do. Judge THAT action. The OPPORTUNITIES block prices the value of LIFTING a weak segment, which is the exact opposite of removing it — a gap worth money is a reason to FIX that segment, never a reason to close it. Do not open by stating the proposed action as if it were your advice; say what it would cost, then what you would do instead.',
  '',
  'Be concise and direct. Six sentences at most. Write for someone reading on a phone between meetings.',
].join('\n');

function factSheet(state: State): string {
  const h = state.hypothesis!;
  const l = state.learned!;
  const p = state.projection;
  // Cents matter below $1,000: an average check rounded from $15.08 to $15 hides
  // $110k across 1.37M guests, which is exactly the kind of figure this node is
  // meant to reason about.
  const money = (v: number) => Math.abs(v) >= 1000
    ? `$${Math.round(v).toLocaleString('en-US')}`
    : `$${v.toFixed(2)}`;
  const lines = [
    `QUESTION: ${state.question}`,
    `METRIC: ${h.metric} · history ${h.lookbackDays} days · asked about the next ${h.horizonDays} days`,
    h.target ? `TARGET NAMED BY THE USER: ${money(h.target)}` : 'TARGET: none named',
    ...(state.entityNote ? [`ENTITY SCOPE: ${state.entityNote}`] : []),
    '',
    // Position is deliberate: the proposal and its SIGN are read before any
    // block that describes upside, so an opportunity figure can never be
    // mistaken for support for removing something.
    ...(state.scenario && state.scenarioPrice
      ? [scenarioBlock(state.scenario, state.scenarioPrice), '']
      : []),
    ...(state.measureFailures?.length ? [`WARNING: these measurements were UNAVAILABLE and are missing from the analysis: ${state.measureFailures.join(', ')}. Say so.`, ''] : []),
    `SOURCE: ${state.sourceNote || 'unknown'}`,
    'MEASURED (actuals):',
    `- periods observed: ${l.stats.n}`,
    `- total: ${money(l.stats.total)} · mean per period: ${money(l.stats.mean)} · median: ${money(l.stats.median)}`,
    `- spread: stdev ${money(l.stats.stdev)}, volatility CV ${l.stats.cv.toFixed(2)} · min ${money(l.stats.min)} · max ${money(l.stats.max)}`,
    `- trend: ${l.trend.direction}, ${l.trend.slopePctOfMean.toFixed(2)}% of the mean per period, fit R²=${l.trend.r2.toFixed(2)}`,
    `- first-to-last change: ${l.growthPct.toFixed(1)}%`,
  ];
  if (l.concentration) {
    lines.push(`- concentration: top entity ${l.concentration.topShare.toFixed(1)}% of total, top 3 ${l.concentration.top3Share.toFixed(1)}%, ${l.concentration.entitiesToHalf} entities make up half`);
  }
  if (l.weekday.length) {
    lines.push(`- weekday pattern: ${l.weekday.slice(0, 3).map(w => `${w.weekday} ${w.index.toFixed(2)}x`).join(', ')}`);
  }
  if (l.outliers.length) {
    lines.push(`- outliers: ${l.outliers.map(o => `${o.label} ${money(o.value)} (${o.z > 0 ? '+' : ''}${o.z.toFixed(1)} sd)`).join(', ')}`);
  }
  if (state.avgCheck > 0) {
    lines.push('', 'UNIT ECONOMICS (measured):');
    lines.push(`- average check ${money(state.avgCheck)} across ${Math.round((state.guests || []).reduce((a, b) => a + b, 0)).toLocaleString('en-US')} guests`);
    const g = summaryStats(state.guests || []);
    if (g.n) lines.push(`- guests per day: mean ${Math.round(g.mean).toLocaleString('en-US')}, median ${Math.round(g.median).toLocaleString('en-US')}`);
    if (state.overShortTotal) lines.push(`- cumulative cash over/short ${money(state.overShortTotal)} over the period`);
  }

  if (l.decomposition.length) {
    lines.push('', 'TRAFFIC vs TICKET (the diagnosis behind each gap):');
    for (const d of l.decomposition.slice(0, 4)) {
      lines.push(`- ${d.weekday}: traffic ${d.trafficIndex.toFixed(2)}x, ticket ${d.ticketIndex.toFixed(2)}x (avg check ${money(d.avgCheck)}) → driven by ${d.driver}`);
    }
  }

  lines.push('', 'DATA LIMITS (state these if they bear on the answer):');
  lines.push(state.laborAvailable
    ? '- labour data present for this window'
    : '- NO labour cost or labour % for this window (R365 stopped carrying it on 2022-02-13). Margin, profit and contribution CANNOT be computed. Revenue is not profit.');
  // Limits that the QUESTION triggers, from the same shared source the
  // descriptive graph reads — so both paths give the same reason for the same
  // gap instead of one of them inventing one.
  for (const l of dataLimits(state.question)) lines.push(`- ${l.text}`);

  if (l.weekdayGaps.length || l.locationGaps.laggards.length || state.items?.labels.length) {
    lines.push('', 'OPPORTUNITIES (computed gaps, not opinions):');
    for (const w of l.weekdayGaps.slice(0, 3)) {
      lines.push(`- ${w.weekday} runs at ${w.index.toFixed(2)}x the average day (${money(w.gapPerDay)} below it). Lifting ${w.weekday} to the average day is worth ${money(w.valueOverHorizon)} over the next ${h.horizonDays} days.`);
    }
    if (l.locationGaps.laggards.length) {
      lines.push(`- median location did ${money(l.locationGaps.median)}. Below it: ${l.locationGaps.laggards.map(x => `${x.label} ${money(x.value)} (+${money(x.upliftToMedian)} to reach median)`).join('; ')}`);
      lines.push(`- lifting every below-median location to the median is worth ${money(l.locationGaps.totalUplift)} over the measured period.`);
    }
    if (state.items?.labels.length) {
      const top = state.items.labels.slice(0, 5).map((n, i) => `${n} ${money(state.items!.values[i] ?? 0)}`);
      lines.push(`- top items: ${top.join(', ')}`);
    }
  }

  lines.push('');
  if (p?.ok) {
    // "When will we hit X" is a different question from "will we hit X", and the
    // arithmetic for it already exists — surface it rather than leaving the model
    // to infer a date from a monthly total.
    if (h.target) {
      const s2 = state.series!;
      const periods = periodsToTarget(s2.labels, s2.values, s2.dates, h.target);
      if (periods !== null) {
        const when = new Date();
        when.setDate(when.getDate() + periods);
        lines.push(`TIME TO TARGET: on the mid path the cumulative total passes ${money(h.target)} in ${periods} period${periods === 1 ? '' : 's'} (around ${when.toISOString().slice(0, 10)})`);
      } else {
        lines.push(`TIME TO TARGET: the mid path does not reach ${money(h.target)} within the projected window`);
      }
    }
    lines.push(
      'PROJECTION (NOT measured — these are estimates):',
      `- method: ${p.method.replace(/_/g, ' ')}`,
      `- assumptions: ${p.assumptions.join('; ')}`,
      `- next ${p.horizon} periods total: ${money(p.totalMid)} (range ${money(p.totalLow)} to ${money(p.totalHigh)})`,
      `- confidence: ${p.confidence} — ${p.confidenceReason}`,
    );
    if (h.target) {
      const cmp = p.totalMid >= h.target ? 'above' : 'below';
      lines.push(`- versus the user's target of ${money(h.target)}: mid path is ${cmp} it`);
    }
  } else if (p) {
    lines.push(`PROJECTION REFUSED: ${p.reason}`);
  }
  return lines.join('\n');
}

async function recommendNode(state: State): Promise<Partial<State>> {
  const facts = factSheet(state);
  // The agent's own systemPrompt is deliberately NOT appended here. It carries
  // instructions written for the descriptive path — including a literal "Always
  // include charts. Use the chart format: ```chart" — which directly contradicts
  // rule 8 and leaked raw chart JSON into a WhatsApp reply. RECOMMEND_RULES
  // already establishes who the reader is, and the fact sheet is the only
  // material this node is allowed to use.
  const system = RECOMMEND_RULES;
  let answer = '';
  try {
    if (isLocalModel(state.model)) {
      answer = await localChat({
        model: state.model, system,
        messages: [{ role: 'user', content: `${facts}\n\nGive the recommendation.` }],
        maxTokens: 900, temperature: 0.2,
      });
    } else {
      const resp = await anthropic.messages.create({
        model: state.model, max_tokens: 900, temperature: 0.2, system,
        messages: [{ role: 'user', content: `${facts}\n\nGive the recommendation.` }],
      });
      answer = resp.content.filter(b => b.type === 'text').map((b: any) => b.text).join('').trim();
    }
  } catch (err: any) {
    console.error(`[business] recommend call failed: ${err.message}`);
    // The statistics are the valuable part and they are already computed, so a
    // model failure degrades to the fact sheet rather than losing the answer.
    answer = facts;
  }
  return { answer: answer || facts, facts: { factSheet: facts } };
}

// ─── wiring ───────────────────────────────────────────────────────────────────
/** Prescriptive questions enter BMLP; everything else leaves for the descriptive graph. */
function afterClassify(s: State): 'build' | typeof END {
  return s.intent === 'prescriptive' ? 'build' : END;
}

/** Exported for tests — compiling this is what catches node/channel collisions. */
export function buildBusinessGraph() {
  return new StateGraph(BusinessState)
    .addNode('classify', classifyNode)
    .addNode('build', buildNode)
    .addNode('measure', measureNode)
    .addNode('learn', learnNode)
    .addNode('evaluate_scenario', scenarioNode)
    .addNode('project', projectNode)
    .addNode('recommend', recommendNode)
    .addEdge(START, 'classify')
    .addConditionalEdges('classify', afterClassify, ['build', END])
    .addEdge('build', 'measure')
    .addEdge('measure', 'learn')
    .addEdge('learn', 'evaluate_scenario')
    .addEdge('evaluate_scenario', 'project')
    .addEdge('project', 'recommend')
    .addEdge('recommend', END);
}

let _compiled: ReturnType<ReturnType<typeof buildBusinessGraph>['compile']> | null = null;
function graph() {
  if (!_compiled) _compiled = buildBusinessGraph().compile();
  return _compiled;
}

/**
 * Which chart actually answers THIS question.
 *
 * Rendering a 30-day projection line for "how do I increase revenue" is a
 * mismatch: the answer's lever is a weekday gap, so the picture should be the
 * gaps. The choice is made from the shape of the question and what LEARN found —
 * deterministically, with no model call, exactly like the routing decision.
 */
export type BusinessChartKind = 'projection' | 'weekday_gaps' | 'laggards' | 'scenario' | 'none';

const FORECAST_SHAPED = /when will|will we|will i|on track|forecast|projection|predict|hit \$|by when|how long until|target|goal/i;

export function chooseBusinessChart(
  h: Hypothesis | null,
  weekdayGapCount: number,
  laggardCount: number,
  projectionOk: boolean,
  scenario?: { scenario: Scenario; price: ScenarioPrice } | null,
): BusinessChartKind {
  if (!h) return projectionOk ? 'projection' : 'none';

  // A priced counterfactual outranks everything: the question is about what a
  // specific day or site is WORTH, and the gaps chart — which plots the value of
  // LIFTING each day — argues the opposite case to the one being asked about.
  if (scenario && !scenario.price.unpriceable && scenario.scenario.target.kind === 'weekday') {
    return 'scenario';
  }

  // A question about whether or when a number will be reached is answered BY the
  // forecast, so the forecast is the chart.
  const forecastQuestion = !!h.target || FORECAST_SHAPED.test(h.question);
  if (forecastQuestion && projectionOk) return 'projection';

  // Otherwise the chart should show the lever the recommendation names. Weekday
  // gaps come first because they are the cheapest thing an operator can act on.
  if (weekdayGapCount > 0) return 'weekday_gaps';
  if (laggardCount >= 2) return 'laggards';
  return projectionOk ? 'projection' : 'none';
}

export interface BusinessResult {
  intent: Intent;
  /** Null when the question was descriptive: the caller should use the other graph. */
  answer: string | null;
  projection: Projection | ProjectionRefusal | null;
  learned: Learned | null;
  hypothesis: Hypothesis | null;
  series: Series | null;
  factSheet: string | null;
  /** Which chart answers this question. Decided without a model call. */
  chartKind: BusinessChartKind;
  /** The counterfactual the user proposed, priced — null when they proposed none. */
  scenario: { scenario: Scenario; price: ScenarioPrice } | null;
}

/**
 * Run the business graph. A descriptive question returns immediately with
 * answer=null and costs nothing — the caller falls through to agent-graph.
 */
export async function runBusinessGraph(
  agentConfig: AgentConfig,
  question: string,
  userId?: string,
  userName?: string,
  forcePrescriptive = false,
): Promise<BusinessResult> {
  const final = await graph().invoke({
    question,
    model: agentConfig.model || 'claude-haiku-4-5',
    systemPrompt: agentConfig.systemPrompt || '',
    userId, userName,
    forceIntent: forcePrescriptive,
    intent: 'descriptive', intentMatched: [],
    hypothesis: null, series: null, crossSection: null, items: null, measureFailures: [], entityNote: null, sourceNote: '', guests: [], avgCheck: 0, overShortTotal: 0, laborAvailable: false,
    learned: null, scenario: null, scenarioPrice: null, projection: null, answer: '', facts: {},
  });

  const scenario = final.scenario && final.scenarioPrice
    ? { scenario: final.scenario, price: final.scenarioPrice }
    : null;
  const chartKind = chooseBusinessChart(
    final.hypothesis ?? null,
    final.learned?.weekdayGaps.length ?? 0,
    final.learned?.locationGaps.laggards.length ?? 0,
    final.projection?.ok === true,
    scenario,
  );

  return {
    intent: final.intent,
    chartKind,
    scenario,
    answer: final.intent === 'prescriptive' ? (final.answer || null) : null,
    projection: final.projection ?? null,
    learned: final.learned ?? null,
    hypothesis: final.hypothesis ?? null,
    series: final.series ?? null,
    factSheet: (final.facts as any)?.factSheet ?? null,
  };
}
