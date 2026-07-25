// Business graph structure and routing.
//
// The compile test exists for the same reason agent-graph-compiles.test.ts does:
// a node named like a state channel is rejected at COMPILE time, which no amount
// of type-checking catches. That bug took the whole agent brain down once.
//
// The routing test asserts the property that keeps this graph cheap and safe: a
// descriptive question must leave at the classify node, making ZERO tool calls
// and ZERO model calls.

import { describe, it, expect, vi, beforeAll } from 'vitest';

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

const localChatSpy = vi.fn(async () => 'Recommendation: hold staffing flat.');

vi.mock('../src/agents/tools.js', () => ({
  AGENT_TOOLS: {},
  executeTool: (name: string, input: unknown, u?: string, n?: string) => executeToolSpy(name),
}));
vi.mock('../src/agents/local-llm.js', () => ({
  isLocalModel: (m: string) => !!m && !m.startsWith('claude'),
  localChat: (...a: unknown[]) => localChatSpy(),
  LOCAL_MODEL: 'qwen3-30b',
}));

const { buildBusinessGraph, runBusinessGraph } = await import('../src/agents/business-graph.js');

const AGENT = { name: 'executive', model: 'qwen3-30b', systemPrompt: 'You are the executive agent.' } as any;

describe('business graph structure', () => {
  it('compiles — no node/channel collision, no dangling edges', () => {
    expect(() => buildBusinessGraph().compile()).not.toThrow();
  });

  it('has every BMLP stage as its own node', () => {
    const compiled: any = buildBusinessGraph().compile();
    const nodes = Object.keys(compiled.nodes ?? {});
    for (const n of ['classify', 'build', 'measure', 'learn', 'project', 'recommend']) {
      expect(nodes).toContain(n);
    }
  });
});

describe('routing — descriptive questions cost nothing', () => {
  it('leaves at classify without touching a tool or a model', async () => {
    executeToolSpy.mockClear(); localChatSpy.mockClear();
    const out = await runBusinessGraph(AGENT, 'what were sales last week');
    expect(out.intent).toBe('descriptive');
    expect(out.answer).toBeNull();
    expect(executeToolSpy).not.toHaveBeenCalled();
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
    expect(executeToolSpy).not.toHaveBeenCalled();

    const forced = await runBusinessGraph(AGENT, 'revenue for the next 30 days', undefined, undefined, true);
    expect(forced.intent).toBe('prescriptive');
    expect(forced.answer).toBeTruthy();
    expect(executeToolSpy).toHaveBeenCalled();
    expect(forced.projection?.ok).toBe(true);
  });
});

describe('the full BMLP path', () => {
  it('measures, learns, projects and recommends for a prescriptive question', async () => {
    executeToolSpy.mockClear(); localChatSpy.mockClear();
    const out = await runBusinessGraph(AGENT, 'will we hit $200k next month');

    expect(out.intent).toBe('prescriptive');
    expect(executeToolSpy).toHaveBeenCalled();              // MEASURE ran
    expect(localChatSpy).toHaveBeenCalledTimes(1);           // exactly ONE model call
    expect(out.answer).toContain('Recommendation');

    // BUILD read the horizon and the target off the question.
    expect(out.hypothesis?.horizonDays).toBe(30);
    expect(out.hypothesis?.target).toBe(200000);

    // LEARN computed statistics from the measured rows.
    expect(out.learned?.stats.n).toBe(21);
    expect(out.learned?.trend.direction).toBe('rising');
    expect(out.learned?.concentration?.topShare).toBeGreaterThan(50);

    // PROJECT produced a labelled range, not a point estimate.
    expect(out.projection?.ok).toBe(true);
    if (out.projection?.ok) {
      expect(out.projection.points).toHaveLength(30);
      expect(out.projection.totalLow).toBeLessThan(out.projection.totalHigh);
      expect(out.projection.assumptions.length).toBeGreaterThan(0);
    }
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

  it('refuses to project when the tool returns too little history', async () => {
    executeToolSpy.mockImplementationOnce(async () => ({
      trend: [{ date: 20260701, revenue: 100 }, { date: 20260702, revenue: 120 }],
    }));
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
