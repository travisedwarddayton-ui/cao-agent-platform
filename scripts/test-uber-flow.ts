// CLI entry point for the Uber flow quality-gate LangGraph.
//
//   npx tsx scripts/test-uber-flow.ts
//
// Exits non-zero if any gate failed — wires up naturally to CI and to the
// pre-deploy guard (run it before `git push` to catch flow regressions
// before they ship).

import { runUberFlowTests } from '../src/reconciliation/uber-flow-tests-graph.js';

async function main(): Promise<void> {
  const result = await runUberFlowTests();
  if (result.outcome !== 'all_pass') {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[test-uber-flow] threw:', err?.message ?? err);
  process.exit(2);
});
