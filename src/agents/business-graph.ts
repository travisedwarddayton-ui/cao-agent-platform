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
import { classifyIntent, frameHypothesis, type Hypothesis, type Intent } from './business-intent.js';
// The tool layer returns WRAPPED results ({trend:[...]}, {ranking:[...]}), never
// bare arrays. rowsOf already knows every wrapper the warehouse tools use, so it
// is reused here rather than reimplemented — assuming a bare array is what made
// this stage silently measure zero periods against live data.
import { rowsOf, toNumber } from './chart-spec.js';
import {
  summaryStats, leastSquares, growthRate, concentration, weekdaySeasonality,
  outliers, project, periodsToTarget,
  type SummaryStats, type Trend, type Concentration, type WeekdayProfile,
  type Outlier, type Projection, type ProjectionRefusal,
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
  /** Measurements that timed out or errored — disclosed in the answer. */
  measureFailures: Annotation<string[]>(),
  learned:      Annotation<Learned | null>(),
  projection:   Annotation<Projection | ProjectionRefusal | null>(),
  answer:       Annotation<string>(),
  /** Everything the answer rests on, for logging and for the caller to render. */
  facts:        Annotation<Record<string, unknown>>(),
});
type State = typeof BusinessState.State;

// ─── node: classify — no model call ───────────────────────────────────────────
function classifyNode(state: State): Partial<State> {
  // An explicit override (the /forecast command) skips the vocabulary entirely.
  // Forcing at the caller alone would not work: this node is where the graph
  // decides whether to run BMLP at all.
  if (state.forceIntent) {
    console.log('[business] intent=prescriptive (forced by caller)');
    return { intent: 'prescriptive', intentMatched: ['forced'] };
  }
  const r = classifyIntent(state.question);
  console.log(`[business] intent=${r.intent}${r.confident ? '' : ' (mixed)'} matched=[${r.matched.slice(0, 3).join(', ')}]`);
  return { intent: r.intent, intentMatched: r.matched };
}

// ─── node: build — frame the hypothesis, no model call ────────────────────────
function buildNode(state: State): Partial<State> {
  const h = frameHypothesis(state.question);
  console.log(`[business] hypothesis metric=${h.metric} lookback=${h.lookbackDays}d horizon=${h.horizonDays}d target=${h.target ?? 'none'}`);
  return { hypothesis: h };
}

// ─── node: measure — real tools, so grounding is inherited ────────────────────
function ymd(d: Date): number { return Number(d.toISOString().slice(0, 10).replace(/-/g, '')); }

async function measureNode(state: State): Promise<Partial<State>> {
  const h = state.hypothesis!;
  const end = new Date();
  const start = new Date(end);
  start.setDate(start.getDate() - Math.min(MAX_LOOKBACK_DAYS, h.lookbackDays));
  const range = { startDate: ymd(start), endDate: ymd(end) };

  // A time series for the trend and the projection; a cross-section for
  // concentration. Both come from tools the descriptive graph already uses.
  // Both measurements are independent and neither is allowed to stall the graph.
  // allSettled + a per-call deadline means a slow or broken tool degrades this
  // stage instead of hanging every stage after it.
  const measured = await Promise.allSettled([
    withTimeout(executeTool('get_revenue_trend', range, state.userId, state.userName), MEASURE_TIMEOUT_MS, 'get_revenue_trend'),
    withTimeout(executeTool('get_location_ranking', range, state.userId, state.userName), MEASURE_TIMEOUT_MS, 'get_location_ranking'),
  ]);
  const unwrap = (r: PromiseSettledResult<unknown>, label: string): Record<string, unknown>[] => {
    if (r.status === 'fulfilled') return rowsOf(r.value);
    console.warn(`[business] ${label} unavailable: ${r.reason?.message ?? r.reason}`);
    return [];
  };
  const trendRows = unwrap(measured[0], 'get_revenue_trend');
  const rankRows  = unwrap(measured[1], 'get_location_ranking');
  const measureFailures = measured
    .map((r, i) => r.status === 'rejected' ? ['revenue trend', 'location ranking'][i] : null)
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
  const crossSection: CrossSection | null = ranks.length
    ? {
        labels: ranks.map((r: any) => String(r.location ?? r.name ?? '')),
        values: ranks.map((r: any) => num(r.totalRevenue ?? r.revenue)).filter(Number.isFinite),
      }
    : null;

  console.log(`[business] measured ${series.values.length} periods, ${crossSection?.values.length ?? 0} entities over ${h.lookbackDays}d${measureFailures.length ? ` (unavailable: ${measureFailures.join(', ')})` : ''}`);
  return { series, crossSection, measureFailures };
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
  };
  console.log(`[business] learned trend=${learned.trend.direction} (r2=${learned.trend.r2.toFixed(2)}) cv=${learned.stats.cv.toFixed(2)} outliers=${learned.outliers.length}`);
  return { learned };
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
  'You are advising the operator of a multi-location bakery business.',
  'You are given COMPUTED STATISTICS and, sometimes, a PROJECTION. These are the only quantities you may state.',
  'HARD RULES:',
  '1. Never state a number that is not in the material below. Do not re-derive, re-round or re-scale anything.',
  '2. A projection is not an actual. When you cite a projected figure, say it is a projection, give its range, and name the method in plain words.',
  '3. If the projection was refused, say plainly that there is not enough history to project, and answer only from the measured statistics.',
  '4. Lead with the recommendation, then the two or three numbers that justify it. No preamble.',
  '5. State the biggest assumption or risk in one sentence at the end.',
  'Be concise and direct. Write for someone reading on a phone.',
].join('\n');

function factSheet(state: State): string {
  const h = state.hypothesis!;
  const l = state.learned!;
  const p = state.projection;
  const money = (v: number) => `$${Math.round(v).toLocaleString('en-US')}`;
  const lines = [
    `QUESTION: ${state.question}`,
    `METRIC: ${h.metric} · history ${h.lookbackDays} days · asked about the next ${h.horizonDays} days`,
    h.target ? `TARGET NAMED BY THE USER: ${money(h.target)}` : 'TARGET: none named',
    '',
    ...(state.measureFailures?.length ? [`WARNING: these measurements were UNAVAILABLE and are missing from the analysis: ${state.measureFailures.join(', ')}. Say so.`, ''] : []),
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
  const system = `${RECOMMEND_RULES}\n\n${state.systemPrompt || ''}`.trim();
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
    .addNode('project', projectNode)
    .addNode('recommend', recommendNode)
    .addEdge(START, 'classify')
    .addConditionalEdges('classify', afterClassify, ['build', END])
    .addEdge('build', 'measure')
    .addEdge('measure', 'learn')
    .addEdge('learn', 'project')
    .addEdge('project', 'recommend')
    .addEdge('recommend', END);
}

let _compiled: ReturnType<ReturnType<typeof buildBusinessGraph>['compile']> | null = null;
function graph() {
  if (!_compiled) _compiled = buildBusinessGraph().compile();
  return _compiled;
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
    hypothesis: null, series: null, crossSection: null, measureFailures: [],
    learned: null, projection: null, answer: '', facts: {},
  });

  return {
    intent: final.intent,
    answer: final.intent === 'prescriptive' ? (final.answer || null) : null,
    projection: final.projection ?? null,
    learned: final.learned ?? null,
    hypothesis: final.hypothesis ?? null,
    series: final.series ?? null,
    factSheet: (final.facts as any)?.factSheet ?? null,
  };
}
