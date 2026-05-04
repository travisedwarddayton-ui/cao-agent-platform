// Dry-run smoke test for the vision-approve flow.
//
// Calls approveViaVision({ mode: 'preview', ... }) directly — the same code
// path the /preview HTTP endpoint uses, just without the Express layer.
// Persists a PreviewBundle to Mongo so we can also exercise that wiring.
//
// Usage:
//   MONGO_URI=... tsx scripts/dry-run-vision.ts [date] [location]
//
// Defaults: date=yesterday, location=Galloway.

import 'dotenv/config';
import { approveViaVision } from '../src/reconciliation/approve-via-vision.js';

function yesterdayISO(): string {
  const d = new Date(Date.now() - 86_400_000);
  return d.toISOString().slice(0, 10);
}

async function main(): Promise<void> {
  const date     = process.argv[2] || yesterdayISO();
  const location = process.argv[3] || 'Galloway';

  console.log(`[dry-run] date=${date} location=${location}`);
  console.log(`[dry-run] mode=preview (no R365 mutations, no live clicks)\n`);

  const startedAt = Date.now();
  const result = await approveViaVision({
    mode:      'preview',
    date,
    locations: [location],
    user:      { userId: 'dry-run-cli', name: 'Dry Run CLI', email: 'travisedwarddayton@gmail.com' },
  });
  const wallMs = Date.now() - startedAt;

  console.log(`\n=== RESULT (wall ${wallMs}ms) ===`);
  console.log(`previewId : ${result.previewId}`);
  console.log(`saved     : ${JSON.stringify(result.saved)}`);
  console.log(`failed    : ${JSON.stringify(result.failed)}`);
  console.log(`reasons   :`);
  for (const [loc, reason] of Object.entries(result.reasons)) {
    console.log(`  ${loc}: ${reason}`);
  }

  for (const [loc, run] of Object.entries(result.agentRuns)) {
    console.log(`\n--- agent run for ${loc} (status=${run.status}) ---`);
    console.log(`  steps=${run.steps.length}  durationMs=${run.durationMs}`);
    console.log(`  tokens: ${run.inputTokens} in / ${run.outputTokens} out / ${run.cacheReadTokens} cached`);
    if (run.reason) console.log(`  reason: ${run.reason}`);
    for (const s of run.steps) {
      console.log(`\n  step ${s.index}  [${s.tool}] ${JSON.stringify(s.params)}`);
      console.log(`    screenshot: ${s.screenshotUri}`);
      const reasoning = s.reasoning || '(no text)';
      const trimmed   = reasoning.length > 400 ? reasoning.slice(0, 400) + '…' : reasoning;
      for (const line of trimmed.split('\n')) console.log(`    | ${line}`);
    }
  }

  console.log(`\nReview the preview at: /reconciliation/preview/${result.previewId}`);
  process.exit(0);
}

main().catch(err => {
  console.error('[dry-run] FATAL:', err.message ?? err);
  console.error(err.stack);
  process.exit(1);
});
