// Business graph structure and routing.
//
// The compile test exists for the same reason agent-graph-compiles.test.ts does:
// a node named like a state channel is rejected at COMPILE time, which no amount
// of type-checking catches. That bug took the whole agent brain down once.
//
// The routing test asserts the property that keeps this graph cheap and safe: a
// descriptive question must leave at the classify node, making ZERO tool calls
// and ZERO model calls.

import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';

beforeAll(() => { process.env.ANTHROPIC_API_KEY ||= 'test-key-not-used'; });

// These are the REAL shapes the warehouse tools return, verified against the
// live container: wrapped objects, not bare arrays, with Neo4j integers as
// {low,high}. An earlier version of this mock returned bare arrays, so the tests
// passed while production measured zero periods. The mock mirrors reality now.
const executeToolSpy = vi.fn(async (name: string) => {
  if (name === 'get_revenue_trend') {
    return {
      trend: Array.from({ length: 21 }, (_, i) => ({
        date: 20260701 + i, revenue: 9000 + i * 60, orders: { low: 300 + i, high: 0 },
      })),
      dateRange: { startDate: 20260701, endDate: 20260721 },
    };
  }
  if (name === 'get_location_ranking') {
    return {
      ranking: [
        { location: 'Bird Road', totalRevenue: 151179.94 },
        { location: 'Islamorada', totalRevenue: 98431.2 },
        { location: 'Kendall', totalRevenue: 40229.83 },
      ],
      dateRange: { startDate: 20260701, endDate: 20260721 },
      source: 'neo4j',
    };
  }
  return {};
});

const localChatSpy = vi.fn(async (_opts?: any) => 'Recommendation: hold staffing flat.');

// R365 is the DEEP source: 2,276 distinct dates from 2020 versus 43 days of Toast
// orders. MEASURE must prefer it, and must drop partial-ingest days — real data
// had one date with 2 of 17 locations reporting, which reads as a $5.8k day
// against a true $56k and would bias every statistic downstream.
const LOCATIONS = ['Bird Road', 'Kendall', 'Coral Way', 'Islamorada', 'Sunset'];
const r365Spy = vi.fn(async () => {
  const rows: Array<{ date: string; location: string; netSales: number; laborCost: number; guestCount: number }> = [];
  const cursor = new Date(Date.UTC(2026, 5, 1));
  for (let d = 0; d < 40; d++) {
    const date = cursor.toISOString().slice(0, 10);
    // Saturdays run hot, so weekday seasonality has something real to find.
    const dayFactor = cursor.getUTCDay() === 6 ? 1.4 : cursor.getUTCDay() === 1 ? 0.7 : 1;
    for (const location of LOCATIONS) {
      // laborCost 0 mirrors reality: R365 stopped carrying it on 2022-02-13.
      rows.push({ date, location, netSales: 11_000 * dayFactor, laborCost: 0, guestCount: 700 * (dayFactor < 1 ? 0.7 : 1), overShort: -12 });
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  // One deliberately incomplete day: a single location reporting.
  rows.push({ date: '2026-07-11', location: 'Bird Road', netSales: 11_000, laborCost: 0, guestCount: 700, overShort: 0 });
  return rows;
});
vi.mock('../src/r365/store.js', () => ({
  getR365RowsInRange: (...a: unknown[]) => r365Spy(),
  getRecentR365Rows: vi.fn(async () => []),
}));

vi.mock('../src/agents/tools.js', () => ({
  AGENT_TOOLS: {},
  executeTool: (name: string, input: unknown, u?: string, n?: string) => executeToolSpy(name),
}));
vi.mock('../src/agents/local-llm.js', () => ({
  isLocalModel: (m: string) => !!m && !m.startsWith('claude'),
  localChat: (opts: unknown) => localChatSpy(opts),
  LOCAL_MODEL: 'qwen3-30b',
}));

const { buildBusinessGraph, runBusinessGraph, chooseBusinessChart } = await import('../src/agents/business-graph.js');

const AGENT = { name: 'executive', model: 'qwen3-30b', systemPrompt: 'You are the executive agent.' } as any;

beforeEach(() => { executeToolSpy.mockClear(); localChatSpy.mockClear(); r365Spy.mockClear(); });

describe('business graph structure', () => {
  it('compiles — no node/channel collision, no dangling edges', () => {
    expect(() => buildBusinessGraph().compile()).not.toThrow();
  });

  it('has every BMLP stage as its own node', () => {
    const compiled: any = buildBusinessGraph().compile();
    const nodes = Object.keys(compiled.nodes ?? {});
    for (const n of ['classify', 'build', 'measure', 'learn', 'evaluate_scenario', 'project', 'recommend']) {
      expect(nodes).toContain(n);
    }
    // 'scenario' and 'scenarioPrice' are state channels — a node may never share
    // a channel's name, and that collision only surfaces at compile time.
    expect(nodes).not.toContain('scenario');
    expect(nodes).not.toContain('scenarioPrice');
  });
});

describe('routing — descriptive questions cost nothing', () => {
  it('leaves at classify without touching a tool or a model', async () => {
    executeToolSpy.mockClear(); localChatSpy.mockClear(); r365Spy.mockClear();
    const out = await runBusinessGraph(AGENT, 'what were sales last week');
    expect(out.intent).toBe('descriptive');
    expect(out.answer).toBeNull();
    expect(executeToolSpy).not.toHaveBeenCalled();
    expect(r365Spy).not.toHaveBeenCalled();
    expect(localChatSpy).not.toHaveBeenCalled();
  });
});

describe('forced prescriptive routing', () => {
  it('runs BMLP on a descriptive-sounding question when the caller forces it', async () => {
    executeToolSpy.mockClear(); localChatSpy.mockClear();
    // Without the override this wording leaves at classify. The override has to
    // reach the classifier — forcing it at the caller alone would do nothing,
    // because that node decides whether BMLP runs at all.
    const plain = await runBusinessGraph(AGENT, 'revenue for the next 30 days');
    expect(plain.intent).toBe('descriptive');
    expect(r365Spy).not.toHaveBeenCalled();

    const forced = await runBusinessGraph(AGENT, 'revenue for the next 30 days', undefined, undefined, true);
    expect(forced.intent).toBe('prescriptive');
    expect(forced.answer).toBeTruthy();
    expect(r365Spy).toHaveBeenCalled();
    expect(forced.projection?.ok).toBe(true);
  });
});

describe('chooseBusinessChart — the picture must match the question', () => {
  const h = (question: string, target: number | null = null) => ({
    metric: 'revenue', entity: null, lookbackDays: 365, horizonDays: 30, target, question,
  }) as any;

  it('shows the FORECAST when the question is about hitting or timing a number', () => {
    expect(chooseBusinessChart(h('will we hit $200k next month', 200000), 3, 3, true)).toBe('projection');
    expect(chooseBusinessChart(h('when will we hit $500k', 500000), 3, 3, true)).toBe('projection');
    expect(chooseBusinessChart(h('are we on track'), 3, 3, true)).toBe('projection');
  });

  it('shows the GAPS when the question asks how to improve', () => {
    // A 30-day forecast line does not answer "how do I increase revenue" — the
    // answer's lever is the weekday gap, so that is what should be drawn.
    expect(chooseBusinessChart(h('how to increase revenue'), 3, 3, true)).toBe('weekday_gaps');
    expect(chooseBusinessChart(h('what should I do'), 2, 5, true)).toBe('weekday_gaps');
  });

  it('falls to laggard locations when there are no weekday gaps', () => {
    expect(chooseBusinessChart(h('how to increase revenue'), 0, 3, true)).toBe('laggards');
  });

  it('needs at least two laggards before drawing a comparison', () => {
    expect(chooseBusinessChart(h('how to increase revenue'), 0, 1, true)).toBe('projection');
  });

  it('draws nothing when there is neither a lever nor a projection', () => {
    expect(chooseBusinessChart(h('how to increase revenue'), 0, 0, false)).toBe('none');
  });
});

describe('MEASURE source preference', () => {
  it('prefers the DEEP R365 series and does not touch the shallow Toast tools', async () => {
    executeToolSpy.mockClear(); r365Spy.mockClear();
    const out = await runBusinessGraph(AGENT, 'will we hit $200k next month');
    expect(r365Spy).toHaveBeenCalled();
    expect(executeToolSpy).not.toHaveBeenCalled();
    expect(out.factSheet).toContain('R365 daily history');
  });

  it('DROPS partial-ingest days rather than averaging them in', async () => {
    const out = await runBusinessGraph(AGENT, 'will we hit $200k next month');
    // 40 complete days were generated plus one single-location day.
    expect(out.learned?.stats.n).toBe(40);
    expect(out.factSheet).toContain('partial-ingest day(s) excluded');
  });

  it('falls back to the Toast tools when R365 has nothing', async () => {
    executeToolSpy.mockClear();
    r365Spy.mockImplementationOnce(async () => []);
    const out = await runBusinessGraph(AGENT, 'will we hit $200k next month');
    expect(executeToolSpy).toHaveBeenCalled();
    expect(out.factSheet).toContain('fallback source');
  });
});

describe('the full BMLP path', () => {
  it('measures, learns, projects and recommends for a prescriptive question', async () => {
    executeToolSpy.mockClear(); localChatSpy.mockClear(); r365Spy.mockClear();
    const out = await runBusinessGraph(AGENT, 'will we hit $200k next month');

    expect(out.intent).toBe('prescriptive');
    expect(r365Spy).toHaveBeenCalled();                      // MEASURE ran
    expect(localChatSpy).toHaveBeenCalledTimes(1);           // exactly ONE model call
    expect(out.answer).toContain('Recommendation');

    // BUILD read the horizon and the target off the question.
    expect(out.hypothesis?.horizonDays).toBe(30);
    expect(out.hypothesis?.target).toBe(200000);

    // LEARN computed statistics from the measured rows.
    expect(out.learned?.stats.n).toBe(40);
    expect(out.learned?.weekday.length).toBeGreaterThan(0);
    // Monday was generated at 0.7x, so it must surface as the biggest gap.
    expect(out.learned?.weekdayGaps[0]?.weekday).toBe('Mon');
    expect(out.learned?.weekdayGaps[0]?.valueOverHorizon).toBeGreaterThan(0);

    // PROJECT produced a labelled range, not a point estimate.
    expect(out.projection?.ok).toBe(true);
    if (out.projection?.ok) {
      expect(out.projection.points).toHaveLength(30);
      expect(out.projection.totalLow).toBeLessThan(out.projection.totalHigh);
      expect(out.projection.assumptions.length).toBeGreaterThan(0);
    }
  });

  it('picks the gaps chart for an improvement question end to end', async () => {
    const out = await runBusinessGraph(AGENT, 'how to increase revenue');
    expect(out.chartKind).toBe('weekday_gaps');
  });

  it('picks the projection chart for a target question end to end', async () => {
    const out = await runBusinessGraph(AGENT, 'will we hit $200k next month');
    expect(out.chartKind).toBe('projection');
  });

  it('refuses to imply margin when labour data is absent, and says so', async () => {
    // Revenue is not profit. R365 has carried no labour cost since 2022-02-13, so
    // the material must state that rather than let a margin claim through.
    const out = await runBusinessGraph(AGENT, 'how to increase revenue');
    expect(out.factSheet).toContain('NO labour cost or labour %');
    expect(out.factSheet).toContain('Revenue is not profit');
  });

  it('gives the model unit economics and a traffic/ticket split', async () => {
    const out = await runBusinessGraph(AGENT, 'how to increase revenue');
    expect(out.factSheet).toContain('UNIT ECONOMICS');
    expect(out.factSheet).toContain('average check');
    expect(out.factSheet).toContain('TRAFFIC vs TICKET');
    expect(out.learned?.decomposition.length).toBeGreaterThan(0);
  });

  it('does NOT inherit the agent prompt that demands chart blocks', async () => {
    // src/agents/index.ts tells the descriptive agent "Always include charts. Use
    // the chart format: ```chart". Appending that to the recommend rules made the
    // model emit raw chart JSON into a WhatsApp reply on the one path that
    // already sends a rendered PNG.
    localChatSpy.mockClear();
    const agentWithChartRule = { ...AGENT, systemPrompt: 'Always include charts. Use the chart format:\n```chart\n{"type":"bar"}\n```' };
    await runBusinessGraph(agentWithChartRule, 'how to increase revenue');
    expect(localChatSpy).toHaveBeenCalledTimes(1);
    const system = localChatSpy.mock.calls[0]?.[0]?.system ?? '';
    expect(system).not.toContain('```chart');
    expect(system).toContain('Never emit a code block');
  });

  it('hands the model computed numbers and a projection marked as not measured', async () => {
    const out = await runBusinessGraph(AGENT, 'how do I increase revenue next quarter');
    expect(out.factSheet).toContain('MEASURED (actuals)');
    expect(out.factSheet).toContain('PROJECTION (NOT measured');
    expect(out.factSheet).toContain('assumptions:');
    expect(out.factSheet).toContain('confidence:');
  });

  it('answers "when" by surfacing periods-to-target, not just the total', async () => {
    const out = await runBusinessGraph(AGENT, 'when will we hit $500k');
    expect(out.intent).toBe('prescriptive');
    expect(out.factSheet).toContain('TIME TO TARGET');
  });

  it('refuses to project when the source returns too little history', async () => {
    r365Spy.mockImplementationOnce(async () => ([
      { date: '2026-07-01', location: 'Bird Road', netSales: 100, laborCost: 1, guestCount: 1 },
      { date: '2026-07-02', location: 'Bird Road', netSales: 120, laborCost: 1, guestCount: 1 },
    ]));
    const out = await runBusinessGraph(AGENT, 'will we hit $50k next month');
    expect(out.projection?.ok).toBe(false);
    if (out.projection && !out.projection.ok) {
      expect(out.projection.reason).toContain('at least');
    }
    expect(out.factSheet).toContain('PROJECTION REFUSED');
  });

  it('degrades to the fact sheet rather than losing the answer when the model fails', async () => {
    localChatSpy.mockRejectedValueOnce(new Error('vllm unavailable'));
    const out = await runBusinessGraph(AGENT, 'what should I do to grow next month');
    expect(out.answer).toContain('MEASURED (actuals)');   // the statistics still land
  });
});

// ─── counterfactuals ──────────────────────────────────────────────────────────
//
// Asked "What if I close on Mondays?" this graph answered "Close on Mondays." and
// then priced the closure as a $53,256 loss in the next sentence. It had no
// representation of a proposed ACTION, so a question about REMOVING a day was
// answered against an opportunities block that only describes ADDING one.
//
// These tests assert the sign survives every stage, and that the proposal reaches
// the model BEFORE any upside figure does.

describe('what-if scenarios', () => {
  it('prices closing Mondays as a LOSS, end to end', async () => {
    const out = await runBusinessGraph(AGENT, 'What if I close on Mondays?');
    expect(out.intent).toBe('prescriptive');
    expect(out.scenario).not.toBeNull();
    expect(out.scenario!.scenario.action).toBe('close');
    // The fixture generates Mondays at 0.7x, so closing must come out negative.
    expect(out.scenario!.price.unpriceable).toBe(false);
    expect(out.scenario!.price.deltaOverHorizon).toBeLessThan(0);
  });

  it('puts the proposal and its sign AHEAD of the opportunities block', async () => {
    // Position is the fix. An opportunity worth $53,256 read before the proposal
    // is what the model turned into "Close on Mondays."
    const out = await runBusinessGraph(AGENT, 'What if I close on Mondays?');
    const fs = out.factSheet!;
    const scenarioAt = fs.indexOf('SCENARIO UNDER EVALUATION');
    const oppsAt = fs.indexOf('OPPORTUNITIES');
    expect(scenarioAt).toBeGreaterThan(-1);
    expect(oppsAt).toBeGreaterThan(-1);
    expect(scenarioAt).toBeLessThan(oppsAt);
    expect(fs).toMatch(/effect on revenue: REMOVES/);
    expect(fs).toMatch(/Do NOT open by recommending the proposed action/);
  });

  it('tells the model a gap is a reason to FIX a day, never to close it', async () => {
    await runBusinessGraph(AGENT, 'What if I close on Mondays?');
    const system = localChatSpy.mock.calls.at(-1)?.[0]?.system ?? '';
    expect(system).toMatch(/SCENARIO UNDER EVALUATION/);
    expect(system).toMatch(/a gap worth money is a reason to FIX that segment, never a reason to close it/);
  });

  it('charts what each day TAKES, not the value of lifting each day', async () => {
    // The gaps chart plots the upside of raising every weekday — a picture that
    // argues the opposite of the question being asked.
    const out = await runBusinessGraph(AGENT, 'What if I close on Mondays?');
    expect(out.chartKind).toBe('scenario');
  });

  it('leaves an ordinary advice question untouched', async () => {
    const out = await runBusinessGraph(AGENT, 'how to increase revenue');
    expect(out.scenario).toBeNull();
    expect(out.chartKind).toBe('weekday_gaps');
    expect(out.factSheet).not.toContain('SCENARIO UNDER EVALUATION');
  });

  it('states that the cost side is missing, so revenue does not settle a closure', async () => {
    const out = await runBusinessGraph(AGENT, 'What if I close on Mondays?');
    expect(out.factSheet).toMatch(/No labour data exists for this window/);
    expect(out.factSheet).toMatch(/net effect is unknown/);
  });
});

describe('shared data limits reach the business path too', () => {
  it('gives the labour cutoff DATE as the reason, not a data-quality story', async () => {
    const out = await runBusinessGraph(AGENT, 'how can we improve our labor cost percentage');
    expect(out.factSheet).toContain('2022-02-13');
    expect(out.factSheet).toMatch(/Do NOT attribute the gap to data-quality test failures/);
  });
});
