// Agent brain as a LangGraph StateGraph — replaces the hand-rolled tool-loop
// in loop.ts. Same public shape (runAgentGraphStream / runAgentGraph) so the
// server wiring is a one-line swap.
//
// Why a graph:
//   The old loop let the model call ONE tool per turn (fine for Claude, which
//   batches; ruinous for local Qwen, which needs a turn per tool → 8+ round
//   trips, context bloat, and it ran out of turns before ever answering).
//
//   This graph makes tool selection a single deterministic PLAN step, gathers
//   the chosen tools in ONE parallel pass, then ALWAYS synthesizes a tool-free
//   answer from the results. Three model calls max (plan, [gather uses none],
//   synthesize) regardless of how many tools are needed — so it fits a small
//   local context window and is model-agnostic.
//
//        START → plan → (empty? ) → synthesize → END
//                   └── gather ────┘
//
import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import Anthropic from '@anthropic-ai/sdk';
import type { AgentConfig } from '@jackchen_me/open-multi-agent';
import { AGENT_TOOLS, executeTool } from './tools.js';
import { appendTurn, type ToolCallRecord } from '../conversations/store.js';
import { verifyAnswer } from './grounding.js';
import type { StreamEvent } from './loop.js';
import { isLocalModel, localChat, renderToolData } from './local-llm.js';
import { buildChartSpec, statsCaption, headlineStat, stripChartFences, computedFactsBlock, rowsOf, type ChartSpec } from './chart-spec.js';
import { renderChartPng } from './chart-render.js';
import { dataLimitsBlock, dataLimits } from './data-limits.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const DEFAULT_TEMPERATURE = 0.2;
const DEFAULT_MODEL = 'claude-haiku-4-5';
const MAX_RESULT_CHARS = 6000; // truncate each tool result fed to synthesis

type Msg = { role: string; content: string };
type PlannedCall = { id: string; name: string; input: Record<string, any> };
type GatheredResult = PlannedCall & { result?: any; error?: string; durationMs: number };
type Noop = (e: StreamEvent) => void;

// ─── date context so the planner can copy exact range values ──────────────────
function buildDateCtx() {
  const d = new Date();
  const iso = (x: Date) => x.toISOString().slice(0, 10);
  const ymd = (x: Date) => Number(iso(x).replace(/-/g, ''));
  const ago = (n: number) => { const c = new Date(d); c.setDate(c.getDate() - n); return c; };
  return {
    todayIso: iso(d), todayYmd: ymd(d),
    d7Iso: iso(ago(7)), d7Ymd: ymd(ago(7)),
    d30Iso: iso(ago(30)), d30Ymd: ymd(ago(30)),
    d90Iso: iso(ago(90)), d90Ymd: ymd(ago(90)),
    d365Iso: iso(ago(365)), d365Ymd: ymd(ago(365)),
  };
}
type DateCtx = ReturnType<typeof buildDateCtx>;

// Tools that take a YYYYMMDD int range / ISO range / a lookback-days number.
const YMD_RANGE = new Set(['get_location_ranking', 'get_top_items', 'get_revenue_trend', 'get_item_sales', 'get_item_copurchase']);
const ISO_RANGE = new Set(['get_r365_window']);

// Fill in sensible defaults for omitted args + clamp semantic search page size,
// so a slightly-underspecified plan still executes correctly.
function normalizeArgs(name: string, input: Record<string, any>, dc: DateCtx): Record<string, any> {
  const a = { ...(input || {}) };
  if (YMD_RANGE.has(name)) { a.startDate ??= dc.d7Ymd; a.endDate ??= dc.todayYmd; }
  if (ISO_RANGE.has(name))  { a.startDate ??= dc.d7Iso; a.endDate ??= dc.todayIso; }
  if (name === 'get_reconciliation') a.days ??= 7;
  if (name.startsWith('search_')) a.topK = Math.min(Number(a.topK) || 30, 50);
  return a;
}

// Compact one-line schema for the planner catalog: name(params): desc
function renderCatalog(tools: Anthropic.Tool[]): string {
  return tools.map(t => {
    const props = (t.input_schema as any)?.properties || {};
    const params = Object.keys(props)
      .map(k => `${k}:${(props[k] as any)?.type || 'any'}`)
      .join(', ');
    const desc = (t.description || '').replace(/\s+/g, ' ').slice(0, 150);
    return `- ${t.name}(${params}) — ${desc}`;
  }).join('\n');
}

// ─── graph state ──────────────────────────────────────────────────────────────
const AgentState = Annotation.Root({
  // immutable context (set once at invoke, never merged-over)
  agentName:      Annotation<string>(),
  systemPrompt:   Annotation<string>(),
  model:          Annotation<string>(),
  temperature:    Annotation<number>(),
  question:       Annotation<string>(),
  history:        Annotation<Msg[]>(),
  tools:          Annotation<Anthropic.Tool[]>(),
  userId:         Annotation<string | undefined>(),
  userName:       Annotation<string | undefined>(),
  dateCtx:        Annotation<DateCtx>(),
  onEvent:        Annotation<Noop>(),
  // produced by nodes
  plan:         Annotation<PlannedCall[]>(),
  missing:      Annotation<string[]>(),   // question parts no tool can answer
  results:      Annotation<GatheredResult[]>(),
  answer:       Annotation<string>(),
  synthSystem:  Annotation<string>(),     // stashed so verify can regenerate
  synthMessages: Annotation<Anthropic.MessageParam[]>(),
  // Chart rendering is opt-in per caller. The web UI renders its own charts in
  // the browser, so only image-capable channels (WhatsApp) ask for a PNG.
  wantsChart:   Annotation<boolean>(),
  chart:        Annotation<{ png: Buffer; title: string } | null>(),
  /** Set when the numeric gate rejected the model's prose. */
  gateFailed:   Annotation<boolean>(),
  // ── derived BEFORE synthesis, so the model cannot contradict them ──────────
  /** Chart definition derived from the rows. Rendered later, read earlier. */
  spec:         Annotation<ChartSpec | null>(),
  /** Reader-facing statistics caption, computed from the same rows. */
  stats:        Annotation<string>(),
  /** One grounded sentence when the result is a single row, not a comparison. */
  headline:     Annotation<string | null>(),
  /** Model-facing authoritative facts (extremes, totals) — injected into synthesis. */
  computed:     Annotation<string>(),
  /** Warehouse limits relevant to this question. Deterministic, from the question. */
  limits:       Annotation<string>(),
  /**
   * The same limits written for the operator. Kept separate because the gate can
   * discard the model's prose, and when it does the REASON must still reach the
   * user — otherwise "labour stopped on 2022-02-13" is computed, injected, and
   * then thrown away with the sentence that carried it.
   */
  limitNote:    Annotation<string>(),
});
type State = typeof AgentState.State;

// ─── node: plan — one call picks the MINIMAL tool set ─────────────────────────
const PLANNER_RULES = `You are the planning step of a data agent. Given the user's question and the available tools, decide which tools (if any) to call to answer it. Output ONLY a JSON object, no prose:
{"tools":[{"name":"tool_name","input":{...}}]}

Also output "missing": a list of things the question asks for that NO available tool can produce (e.g. a forecast, a metric with no matching tool). Leave it [] when the tools fully cover the question. Full output shape:
{"tools":[{"name":"...","input":{...}}], "missing":["..."]}

Rules:
- Select the MINIMAL set. Most questions need 1 tool. Do NOT call tools "just in case".
- "Combo / pairing / bought-together / cross-sell / X with Y" questions → use get_item_copurchase with {itemA, itemB, ...}. NEVER estimate co-purchase from single-item totals.
- "How many / how much of a SPECIFIC named item" (e.g. "how many croquetas", "empanada sales") → use get_item_sales with {item, startDate, endDate}. It returns the EXACT total with NO limit — never use get_top_items to count one item (a top-N limit can drop it).
- "Top / best sellers" RANKING questions → use get_top_items. Only set limit if the user asked for a specific count ("top 5"); otherwise omit limit.
- Other rankings / totals / revenue / labor% → the AGGREGATE tools (get_location_ranking, get_revenue_trend, get_r365_window). These return exact numbers.
- UNIT ECONOMICS — "average check", "average ticket", "spend per guest/head", "guest count", "how many customers", "labor %", "over/short" → get_r365_window. It returns avgCheck, guestCount and laborPct per location PLUS a chain-wide totals object. NEVER answer an average-check question from get_revenue_trend: revenue alone cannot produce it.
- BUT plain SALES/REVENUE questions ("how many sales today", "revenue this week", "what did we take") → get_revenue_trend or get_location_ranking, which read Toast. get_r365_window reads R365 finance, which lands a DAY BEHIND — using it for "today" returns zeros for a day that actually traded.
- Fuzzy / descriptive ("busy Saturday mornings", "orders like…", "anything about maintenance") → use the SEMANTIC search_* tools.
- Only add get_data_quality_report / get_proven_cash_overshort / get_cash_rule when the question is specifically about cash, over/short, deposits, or labor-% reliability.
- Only add get_data_freshness if the user is asking how current/stale the data is, or challenges a prior number.
- If no tool is needed (greeting, clarification, general chat), return {"tools":[]}.
- NEVER impose an artificial row limit to "count" or "total" something — pick a tool that returns the complete figure.
- Fill date arguments using the DATE CONTEXT. YYYYMMDD-int tools: get_location_ranking/get_top_items/get_revenue_trend/get_item_sales. ISO-date tools: get_r365_window. get_reconciliation takes {days}. For "last 12 months" use the 365-days-ago value; "last quarter/3 months" use 90-days-ago.`;

function extractJson(text: string): any | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

async function planNode(state: State): Promise<Partial<State>> {
  const dc = state.dateCtx;
  const catalog = renderCatalog(state.tools);
  const dateBlock =
    `DATE CONTEXT: today=${dc.todayIso} (${dc.todayYmd}); 7-days-ago=${dc.d7Iso} (${dc.d7Ymd}); 30-days-ago=${dc.d30Iso} (${dc.d30Ymd}); 90-days-ago=${dc.d90Iso} (${dc.d90Ymd}); 365-days-ago=${dc.d365Iso} (${dc.d365Ymd}).`;
  const histTail = state.history.slice(-4).map(h => `${h.role}: ${h.content}`).join('\n');

  const sys = `${PLANNER_RULES}\n\n${dateBlock}\n\nAVAILABLE TOOLS:\n${catalog}`;
  const userMsg = (histTail ? `Recent conversation:\n${histTail}\n\n` : '') +
    `Question: ${state.question}\n\nReturn the JSON plan.`;

  let parsed: any = null;
  try {
    // Provider is chosen by model id: anything not "claude*" goes to the local
    // vLLM endpoint. Same prompt, same JSON contract, same downstream handling.
    if (isLocalModel(state.model)) {
      const text = await localChat({
        model: state.model, system: sys,
        messages: [{ role: 'user', content: userMsg }],
        maxTokens: 700, temperature: 0,
      });
      parsed = extractJson(text);
    } else {
      const resp = await anthropic.messages.create({
        model: state.model, max_tokens: 700, temperature: 0,
        system: sys, messages: [{ role: 'user', content: userMsg }],
      });
      const text = resp.content.filter(b => b.type === 'text').map((b: any) => b.text).join('');
      parsed = extractJson(text);
    }
  } catch (err: any) {
    console.warn(`[agent-graph] plan call failed: ${err.message}`);
  }

  const valid = new Set(state.tools.map(t => t.name));
  const raw: any[] = Array.isArray(parsed?.tools) ? parsed.tools : [];
  const plan: PlannedCall[] = raw
    .filter(c => c && typeof c.name === 'string' && valid.has(c.name))
    .filter((c, i, arr) => arr.findIndex(o => o.name === c.name && JSON.stringify(o.input) === JSON.stringify(c.input)) === i)
    .slice(0, 6) // hard cap — never gather more than 6 tools
    .map((c, i) => ({ id: `plan_${i}`, name: c.name, input: normalizeArgs(c.name, c.input || {}, dc) }));

  const missing: string[] = Array.isArray(parsed?.missing) ? parsed.missing.map(String).filter(Boolean) : [];

  // Warehouse limits are a property of the QUESTION, not of the results, so they
  // are resolved here and reach every downstream node — including the ones that
  // run when no tool was planned at all.
  const applicable = dataLimits(state.question);
  const limits = dataLimitsBlock(state.question);
  const limitNote = applicable.map(l => l.userText).join(' ');
  if (limits) console.log(`[agent-graph] ${state.agentName} data limits apply: ${applicable.map(l => l.id).join(', ')}`);

  console.log(`[agent-graph] ${state.agentName} plan → [${plan.map(p => p.name).join(', ') || '(none)'}]${missing.length ? ` missing=[${missing.join('; ')}]` : ''}`);
  // Let the UI paint pills immediately.
  plan.forEach((p, i) => state.onEvent({ type: 'tool_planning', name: p.name, index: i }));
  return { plan, missing, limits, limitNote };
}

// ─── node: gather — execute the planned tools in ONE parallel pass ────────────
async function gatherNode(state: State): Promise<Partial<State>> {
  const results = await Promise.all(state.plan.map(async (p, idx): Promise<GatheredResult> => {
    const t0 = Date.now();
    state.onEvent({ type: 'tool_start', name: p.name, input: p.input, index: idx });
    try {
      const result = await executeTool(p.name, p.input, state.userId, state.userName);
      const durationMs = Date.now() - t0;
      const rowCount =
        Array.isArray(result)                     ? result.length
        : Array.isArray((result as any)?.results) ? (result as any).results.length
        : Array.isArray((result as any)?.ranking) ? (result as any).ranking.length
        : Array.isArray((result as any)?.items)   ? (result as any).items.length
        : Array.isArray((result as any)?.summary) ? (result as any).summary.length
        : undefined;
      state.onEvent({ type: 'tool_end', name: p.name, index: idx, rowCount, durationMs });
      return { ...p, result, durationMs };
    } catch (err: any) {
      const durationMs = Date.now() - t0;
      console.error(`[agent-graph] tool ${p.name} error: ${err.message}`);
      state.onEvent({ type: 'tool_end', name: p.name, index: idx, error: err.message, durationMs });
      return { ...p, error: err.message, durationMs };
    }
  }));
  return { results };
}

// ─── node: derive — arithmetic over the rows, BEFORE the model writes ─────────
//
// This node exists because of a specific failure. Asked "which location is doing
// worst?", one message contained BOTH "Lowest shown: Tampa $123,955" (computed)
// and "the worst-performing location is Bird Road, $84,492.22" (written) — two
// different answers, because the statistics were computed AFTER the model wrote
// and then stacked on top of its prose. Two independent producers of the same
// claim will eventually disagree.
//
// So the arithmetic now runs first and its conclusions are handed to the model as
// authoritative. The model writes prose around fixed numbers instead of racing
// them. Nothing here calls a model, and failure is soft: no spec simply means the
// answer goes out as text, exactly as before.
function deriveNode(state: State): Partial<State> {
  try {
    const spec = buildChartSpec(state.results, state.question);
    if (spec) {
      return { spec, stats: statsCaption(spec), computed: computedFactsBlock(spec), headline: null };
    }
    // No comparison in the rows. A single row is still an answer — a headline.
    const headline = headlineStat(state.results);
    if (headline) {
      return {
        spec: null, stats: '', headline,
        computed: `COMPUTED FACTS (AUTHORITATIVE — state this figure exactly):\n- ${headline}`,
      };
    }
    // Nothing chartable and no headline. The rows either came back empty or came
    // back all-zero, and the difference between those and a real zero matters:
    // "Today's net sales are $0" was reported for a day that had taken $60,001,
    // because the R365 feed lands a day behind Toast. An empty source is a
    // statement about the SOURCE, never about the business.
    const empty = state.results.some(r => !r.error && rowsOf(r.result).length > 0);
    return {
      spec: null, stats: '', headline: null,
      computed: empty
        ? 'COMPUTED FACTS: the retrieved rows contain no non-zero figure for this period. Do NOT state a zero as a result — say the source has not reported for that period yet and name a period you can cover.'
        : 'COMPUTED FACTS: the tools returned no rows for this period. Do NOT state a zero or any figure — say plainly that nothing has been reported for that period.',
    };
  } catch (err: any) {
    console.warn(`[agent-graph] derive failed (answer unaffected): ${err.message}`);
    return { spec: null, stats: '', headline: null, computed: '' };
  }
}

// ─── node: synthesize — always runs, tool-free, streams the answer ────────────
const GROUNDING = `You are answering from retrieved data. State ONLY numbers that appear in the tool results provided below. If the results don't contain a figure the user asked for, say you don't have it — never invent, estimate, or recall a number from training. Disclose data freshness if a freshness result is present. Be concise and direct.`;

// Restores the charting behavior the old orientation context carried. The
// frontend renders any fenced ```chart block (JSON) as a Chart.js visual.
const CHART_INSTRUCTIONS = [
  'VISUALS: when the answer involves a ranking, a trend over time, a comparison across locations, or a share/mix, ALSO include a chart as a fenced code block tagged chart, using EXACT numbers from the tool results. Format:',
  '```chart',
  '{"type":"bar","title":"Top items this week","labels":["Croqueta","Cortadito"],"datasets":[{"label":"Revenue ($)","data":[151179.94,40229.83],"backgroundColor":"#00b894"}]}',
  '```',
  'Use "line" for time trends, "bar" for rankings/comparisons, "doughnut" for share/mix. Always include a chart for "top", "ranking", "best", "by location", "trend", or "over time" questions. Put prose around the chart.',
].join('\n');

/** Join the prompt sections that are actually present. */
function assemble(...parts: Array<string | undefined>): string {
  return parts.map(p => (p || '').trim()).filter(Boolean).join('\n\n');
}

async function synthesizeNode(state: State): Promise<Partial<State>> {
  const model = state.model;
  state.onEvent({ type: 'turn_start', turn: 0, model });

  const missingNoteFor = (): string => state.missing?.length
    ? `\n\nThe available tools do NOT provide: ${state.missing.join('; ')}. Do NOT state any figure or fact for those — explicitly say you don't have that data.`
    : '';

  // ── local model path ───────────────────────────────────────────────────────
  // vLLM has no native tool_use/tool_result blocks, and synthesis runs with NO
  // tools anyway (the graph forces a text answer), so the data is rendered as
  // flat text under the same grounding rules. Chart instructions are omitted:
  // the only local consumer today is WhatsApp, which strips chart blocks, and
  // the tokens are better spent on the data inside a 24k window.
  if (isLocalModel(model)) {
    const data = state.plan.length > 0 ? renderToolData(state.results) : '';
    // The agent's own systemPrompt says "Always include charts. Use the chart
    // format: ```chart". That is written for the browser, which renders those
    // blocks. Here the chart is rendered server-side and sent as an image, and a
    // model that replies with ONLY a chart block leaves nothing to say — which is
    // exactly what happened to "How many sales today?": the figure was retrieved
    // and then discarded.
    const NO_MARKUP = 'Answer in plain sentences. Do NOT output a chart block, JSON, or any code fence — a chart is rendered separately from the data. State the figures in the prose itself.';
    const system = assemble(
      state.plan.length > 0 ? `${GROUNDING}${missingNoteFor()}` : '',
      state.limits,
      state.computed,
      NO_MARKUP,
      state.systemPrompt,
    );
    const userContent = data
      ? `${state.question}\n\nDATA (the ONLY permitted source of truth):\n${data}`
      : state.question;

    let answer = '';
    try {
      answer = await localChat({
        model, system,
        messages: [
          ...state.history.map(h => ({ role: h.role === 'assistant' ? 'assistant' as const : 'user' as const, content: h.content })),
          { role: 'user' as const, content: userContent },
        ],
        maxTokens: 1200, temperature: state.temperature,
      });
    } catch (err: any) {
      console.error(`[agent-graph] local synthesis failed: ${err.message}`);
      answer = `I could not reach the local model to answer that (${err.message}).`;
    }
    state.onEvent({ type: 'text_delta', delta: answer });
    // synthMessages stays empty: the verify node's regenerate path is
    // Anthropic-shaped, and the local path is gated to the deterministic
    // numeric check, which never regenerates.
    return { answer, synthSystem: system, synthMessages: [] };
  }

  const messages: Anthropic.MessageParam[] = [
    ...state.history.map(h => ({ role: h.role as 'user' | 'assistant', content: h.content })),
  ];

  if (state.plan.length > 0) {
    // Native tool-use shape: user question → assistant tool_use → user tool_result.
    messages.push({ role: 'user', content: state.question });
    messages.push({
      role: 'assistant',
      content: state.plan.map(p => ({ type: 'tool_use' as const, id: p.id, name: p.name, input: p.input })),
    });
    messages.push({
      role: 'user',
      content: state.results.map(r => ({
        type: 'tool_result' as const,
        tool_use_id: r.id,
        content: (r.error ? JSON.stringify({ error: r.error }) : JSON.stringify(r.result ?? null)).slice(0, MAX_RESULT_CHARS),
      })),
    });
  } else {
    messages.push({ role: 'user', content: state.question });
  }

  const missingNote = state.missing?.length
    ? `\n\nThe available tools do NOT provide: ${state.missing.join('; ')}. Do NOT state any figure or fact for those — explicitly say you don't have that data.`
    : '';
  const system = state.plan.length > 0
    ? assemble(`${GROUNDING}${missingNote}`, state.limits, state.computed, CHART_INSTRUCTIONS, state.systemPrompt)
    : assemble(state.limits, state.systemPrompt);

  let answer = '';
  const stream = anthropic.messages.stream({
    model, max_tokens: 2048,
    ...(model.startsWith('claude-opus-4-7') ? {} : { temperature: state.temperature }),
    system,
    messages, // NO tools — force a text answer
  });
  stream.on('text', (delta: string) => { answer += delta; state.onEvent({ type: 'text_delta', delta }); });
  await stream.finalMessage();

  return { answer, synthSystem: system, synthMessages: messages };
}

// ─── node: verify — the anti-fabrication backstop (deterministic + judge) ─────
async function verifyNode(state: State): Promise<Partial<State>> {
  if (state.plan.length === 0) return {};   // conversational answer — nothing to ground
  // Only pay for the LLM judge when the results carry text worth semantic-checking
  // (semantic search / email / compliance); pure aggregates use the fast numeric gate.
  // The LLM judge is Anthropic-shaped; on the local path it is skipped and the
  // deterministic numeric provenance check carries the gate on its own. Skipping
  // it loses entity-level checking, so a local answer is grounded on numbers but
  // not fact-checked on names — a real reduction, made explicit rather than
  // silently routing a judge call to a different provider than the answer.
  const useJudge = !isLocalModel(state.model) && state.plan.some(p =>
    p.name.startsWith('search_') || p.name.includes('email') || p.name.includes('compliance'));

  const resultsForCheck = state.results.map(r => r.error ? { error: r.error } : r.result);
  const v = await verifyAnswer(state.model, resultsForCheck, state.answer, useJudge);
  if (v.ok) return {};

  // No Anthropic-shaped history to regenerate from on the local path: report the
  // ungrounded draft rather than silently shipping it.
  if (isLocalModel(state.model)) {
    // A computed statistic (an average, a share, a total) is never literally in
    // the rows, so the gate rejects it by construction. Refusing was the wrong
    // response: fall through to the chart node, which writes the statistics
    // itself from the same rows. Only if there is nothing chartable does the
    // user hear that we could not answer.
    console.warn(`[agent-graph] ${state.agentName} prose failed the numeric gate (${v.unsupported.slice(0, 4).join(' | ')}) — substituting computed statistics`);
    return { gateFailed: true };
  }

  console.warn(`[agent-graph] ${state.agentName} verify FAILED — ungrounded: ${v.unsupported.slice(0, 6).join(' | ')}`);
  // Tell the UI to discard the streamed draft, then regenerate under a hard constraint.
  state.onEvent({ type: 'correction', reason: 'removing statements not supported by the data' });

  const fixSystem = `${state.synthSystem}\n\n── CORRECTION ──\nThe following statements in your previous answer were NOT supported by the tool results and are FORBIDDEN: ${v.unsupported.join(' | ')}. Re-answer using ONLY figures and facts present in the tool results. For anything the data does not contain, say plainly that you don't have that data. Do not restate the forbidden claims in any form.`;
  let fixed = '';
  const stream = anthropic.messages.stream({
    model: state.model, max_tokens: 2048,
    ...(state.model.startsWith('claude-opus-4-7') ? {} : { temperature: 0 }),
    system: fixSystem,
    messages: state.synthMessages,
  });
  stream.on('text', (delta: string) => { fixed += delta; state.onEvent({ type: 'text_delta', delta }); });
  await stream.finalMessage();
  return { answer: fixed || state.answer };
}

// ─── node: decline — honest terminal when no tool covers a data question ──────
async function declineNode(state: State): Promise<Partial<State>> {
  state.onEvent({ type: 'turn_start', turn: 0, model: state.model });
  // When a warehouse limit explains the refusal, LEAD with it. "History starts
  // 2020-05-01" is an answer the operator can act on; "I couldn't find it" is
  // not, and a 2019 question previously got the second one.
  const limits = dataLimits(state.question).map(l => l.userText);
  const why = limits.length
    ? limits.join(' ')
    : `I don't have a tool that can answer that: ${state.missing.join('; ')}. I won't guess a number.`;
  const msg = `${why} Here's what I *can* pull if useful: sales totals, item counts, item co-purchase/pairing rates, location rankings, revenue trends, R365 finance, and reconciliation.`;
  // stream it so the UI renders identically to a normal answer
  for (const chunk of msg.match(/\S+\s*/g) || [msg]) state.onEvent({ type: 'text_delta', delta: chunk });
  return { answer: msg };
}

// ─── node: chart — derive a mobile PNG from the TOOL ROWS, not from the model ──
//
// Entered only when the caller asked for an image and the answer was actually
// built from data. The spec is derived from the gathered rows, so the plotted
// numbers cannot drift from what the warehouse returned — the model wrote the
// prose, it has no say in the geometry. Failure is always soft: a null chart
// means the text answer goes out alone.
async function chartNode(state: State): Promise<Partial<State>> {
  try {
    // Whatever the model wrote, chart markup never reaches a user from here.
    const prose = stripChartFences(state.answer);
    // Derived in the derive node, BEFORE synthesis — the same object the model's
    // authoritative facts were written from, so the caption and the prose are
    // guaranteed to be describing one set of numbers.
    const spec = state.spec;

    // A warehouse limit is the REASON behind the answer, so it survives the gate.
    // Without this, "labour stopped on 2022-02-13" was computed, injected into
    // the prompt, and then discarded along with the prose the gate rejected —
    // leaving the operator with a chart of zeroes and no explanation.
    const withNote = (body: string) => (state.limitNote ? `${state.limitNote}\n\n${body}`.trim() : body);

    if (!spec) {
      // One row is a headline, not a chart. Answer it rather than dropping it.
      const headline = state.headline;
      if (state.gateFailed) {
        // A limit note already explains WHY there is no answer, so appending the
        // generic "I could not give you a grounded answer" undercuts it — "History
        // starts 2020-05-01" followed by a shrug reads as two different replies.
        const msg = headline ? withNote(headline)
          : state.limitNote ? state.limitNote
          : 'I could not give you a grounded answer for that from the data I retrieved. Try naming a metric and a period, for example "revenue by location this week".';
        state.onEvent({ type: 'text_delta', delta: msg });
        return { chart: null, answer: msg };
      }
      if (!prose && headline) {
        state.onEvent({ type: 'text_delta', delta: withNote(headline) });
        return { chart: null, answer: withNote(headline) };
      }
      return { chart: null, answer: prose || withNote(state.answer) };
    }
    const png = await renderChartPng(spec);
    const stats = state.stats || statsCaption(spec);
    // Statistics computed from the rows always lead. When the model's prose
    // survived the gate it is kept underneath for context; when it did not, the
    // computed statistics stand alone.
    const answer = state.gateFailed ? withNote(stats) : `${stats}\n\n${prose}`.trim();
    state.onEvent({ type: 'text_delta', delta: '' });
    return { chart: png ? { png, title: spec.title } : null, answer };
  } catch (err: any) {
    console.warn(`[agent-graph] chart node failed (answer unaffected): ${err.message}`);
    return { chart: null };
  }
}

// ─── graph wiring ─────────────────────────────────────────────────────────────
function afterPlan(s: State): 'gather' | 'synthesize' | 'decline' {
  // Data question with NO covering tool → honest decline (never fabricate).
  if (s.plan.length === 0 && (s.missing?.length ?? 0) > 0) return 'decline';
  // Greeting / conversational → answer directly (verify is a no-op with no tools).
  if (s.plan.length === 0) return 'synthesize';
  return 'gather';
}

/** Only chart when the caller can display an image AND data was retrieved. */
function afterVerify(s: State): 'render_chart' | typeof END {
  return s.wantsChart && s.plan.length > 0 ? 'render_chart' : END;
}

let _compiled: ReturnType<ReturnType<typeof buildGraph>['compile']> | null = null;
/** Exported for tests: compiling this is what catches node/channel collisions. */
export function buildGraph() {
  return new StateGraph(AgentState)
    .addNode('planning', planNode)
    .addNode('gather', gatherNode)
    .addNode('derive', deriveNode)
    .addNode('synthesize', synthesizeNode)
    .addNode('verify', verifyNode)
    .addNode('decline', declineNode)
    .addNode('render_chart', chartNode)
    .addEdge(START, 'planning')
    .addConditionalEdges('planning', afterPlan, ['gather', 'synthesize', 'decline'])
    .addEdge('gather', 'derive')
    .addEdge('derive', 'synthesize')
    .addEdge('synthesize', 'verify')
    .addConditionalEdges('verify', afterVerify, ['render_chart', END])
    .addEdge('render_chart', END)
    .addEdge('decline', END);
}
function graph() {
  if (!_compiled) _compiled = buildGraph().compile();
  return _compiled;
}

// ─── public entry points (same signatures as loop.ts) ─────────────────────────

/** Chart produced by the most recent invoke. Read immediately via
 *  runAgentGraphWithChart, which serialises around it. */
let lastChart: { png: Buffer; title: string } | null = null;
export async function runAgentGraphStream(
  agentConfig: AgentConfig,
  userMessage: string,
  history: Array<{ role: string; content: string }> = [],
  userId: string | undefined,
  onEvent: (event: StreamEvent) => void,
  userName?: string,
  conversationId?: string,
  wantsChart = false,
): Promise<string> {
  const tools = AGENT_TOOLS[agentConfig.name] || [];

  const final = await graph().invoke({
    agentName:    agentConfig.name,
    systemPrompt: agentConfig.systemPrompt || '',
    model:        agentConfig.model || DEFAULT_MODEL,
    temperature:  DEFAULT_TEMPERATURE,
    question:     userMessage,
    history,
    tools,
    userId,
    userName,
    dateCtx:      buildDateCtx(),
    onEvent,
    wantsChart,
    plan: [], missing: [], results: [], answer: '', synthSystem: '', synthMessages: [],
    chart: null, gateFailed: false,
    spec: null, stats: '', headline: null, computed: '', limits: '', limitNote: '',
  });

  lastChart = (final as any).chart ?? null;

  const answer = final.answer || 'I could not compose an answer — please rephrase.';

  if (conversationId && userId) {
    const toolCalls: ToolCallRecord[] = (final.results || []).map((r: GatheredResult) => ({
      name: r.name, input: r.input,
      ...(r.error ? { error: r.error } : { result: r.result }),
      durationMs: r.durationMs,
    }));
    await appendTurn({
      conversationId, userId, agent: agentConfig.name, role: 'assistant',
      text: answer, toolCalls: toolCalls.length ? toolCalls : undefined,
    }).catch(err => console.warn(`[agent-graph] persist turn failed: ${err.message}`));
  }
  return answer;
}

/**
 * Same graph, but also returns a rendered chart when the question turned out to
 * be analytic. For image-capable channels only — the web UI draws its own charts
 * client-side and leaves wantsChart false, so its behaviour is unchanged.
 *
 * Serialised on a module-level promise chain: the compiled graph is shared, so
 * two concurrent invokes would otherwise race on the chart stash.
 */
let chartGate: Promise<unknown> = Promise.resolve();
export async function runAgentGraphWithChart(
  agentConfig: AgentConfig,
  userMessage: string,
  history: Array<{ role: string; content: string }> = [],
  userId?: string,
  userName?: string,
  conversationId?: string,
): Promise<{ answer: string; chart: { png: Buffer; title: string } | null }> {
  const run = chartGate.then(async () => {
    lastChart = null;
    const answer = await runAgentGraphStream(
      agentConfig, userMessage, history, userId, () => {}, userName, conversationId, true,
    );
    return { answer, chart: lastChart };
  });
  chartGate = run.then(() => undefined, () => undefined);
  return run;
}

// Non-streaming variant — same graph, events swallowed.
export async function runAgentGraph(
  agentConfig: AgentConfig,
  userMessage: string,
  history: Array<{ role: string; content: string }> = [],
  userId?: string,
  userName?: string,
  conversationId?: string,
): Promise<string> {
  return runAgentGraphStream(agentConfig, userMessage, history, userId, () => {}, userName, conversationId);
}
