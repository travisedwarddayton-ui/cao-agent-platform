// The graph must COMPILE. This test exists because it didn't.
//
// A node named the same as a state channel ("chart") is rejected by LangGraph at
// compile time, not at type-check time. tsc was clean and 668 tests were green
// while buildGraph() threw on its first call — which meant runAgentGraphStream
// threw for EVERY caller: WhatsApp, the web dashboard, and the email agent. The
// only thing that would have caught it is compiling the graph, so that is what
// this file does.
//
// Any future node/channel collision, dangling edge, or unreachable conditional
// target fails here instead of in production.

import { describe, it, expect, vi, beforeAll } from 'vitest';

// The module constructs an Anthropic client at import time.
beforeAll(() => { process.env.ANTHROPIC_API_KEY ||= 'test-key-not-used'; });

vi.mock('../src/agents/tools.js', () => ({
  AGENT_TOOLS: { executive: [{ name: 'get_top_items' }] },
  executeTool: vi.fn(async () => ({})),
}));
vi.mock('../src/conversations/store.js', () => ({ appendTurn: vi.fn(async () => {}) }));
vi.mock('../src/agents/grounding.js', () => ({ verifyAnswer: vi.fn(async () => ({ ok: true, unsupported: [] })) }));

describe('agent graph', () => {
  it('compiles — no node/channel name collision, no dangling edges', async () => {
    const { buildGraph } = await import('../src/agents/agent-graph.js');
    expect(() => buildGraph().compile()).not.toThrow();
  });

  it('exposes every node the conditional edges can route to', async () => {
    const { buildGraph } = await import('../src/agents/agent-graph.js');
    const compiled: any = buildGraph().compile();
    const nodes = Object.keys(compiled.nodes ?? {});
    // 'render_chart' must NOT be named 'chart': that is the state channel.
    for (const expected of ['planning', 'gather', 'derive', 'synthesize', 'verify', 'decline', 'render_chart']) {
      expect(nodes).toContain(expected);
    }
    expect(nodes).not.toContain('chart');
    // Same trap, new channels: 'spec', 'stats', 'computed' and 'limits' are all
    // state now, so none of them may ever be used as a node name.
    for (const channel of ['spec', 'stats', 'headline', 'computed', 'limits']) {
      expect(nodes).not.toContain(channel);
    }
  });

  it('derives the facts BEFORE synthesis, not after', async () => {
    // Ordering is the entire fix for the contradiction bug: statistics computed
    // after the model wrote were stacked on top of prose produced independently,
    // so one message could name Tampa as the lowest and Bird Road as the worst.
    // gather → derive → synthesize is what makes the model write around numbers
    // it has already been given.
    const { buildGraph } = await import('../src/agents/agent-graph.js');
    const compiled: any = buildGraph().compile();
    const edges: Array<[string, string]> = [...(compiled.builder?.allEdges ?? compiled.allEdges ?? [])];
    const has = (a: string, b: string) => edges.some(([x, y]) => x === a && y === b);
    // Guard the guard: an empty edge list would make every negative assertion
    // below pass for the wrong reason.
    expect(edges.length).toBeGreaterThan(3);
    expect(has('gather', 'derive')).toBe(true);
    expect(has('derive', 'synthesize')).toBe(true);
    expect(has('gather', 'synthesize')).toBe(false);
  });
});
