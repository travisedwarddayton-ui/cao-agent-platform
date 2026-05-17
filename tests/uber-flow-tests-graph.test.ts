// Vitest wrapper around the Uber flow quality-gate LangGraph.
//
// Runs runUberFlowTests() (the test LangGraph) and asserts every gate
// passed. Any failure here means a flow invariant has regressed and the
// commit graph + driver need updating.
//
// To see WHICH gate failed, run:
//   npm test -- uber-flow-tests-graph
// or
//   npx tsx scripts/test-uber-flow.ts

import { describe, it, expect } from 'vitest';
import { runUberFlowTests } from '../src/reconciliation/uber-flow-tests-graph.js';

describe('Uber flow quality gates', () => {
  it('all quality gates pass — flow is structurally correct', async () => {
    const result = await runUberFlowTests();
    if (result.outcome !== 'all_pass') {
      const failures = result.results
        .filter(r => r.status === 'fail')
        .map(r => `  ✗ ${r.gate}: ${r.reason}`)
        .join('\n');
      throw new Error(
        `${result.failed}/${result.total} quality gate(s) failed. The Uber flow needs updating:\n${failures}`,
      );
    }
    expect(result.outcome).toBe('all_pass');
    expect(result.failed).toBe(0);
    expect(result.passed).toBe(result.total);
  });
});
