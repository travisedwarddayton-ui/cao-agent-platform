// Smoke-test runAgentWithToolsStream directly (no HTTP, no auth, no Mongo).
// Confirms the streaming agent loop:
//   1. emits text deltas as they arrive (visible in real time)
//   2. handles tool calls + tool results in mid-loop
//   3. returns the final accumulated text matching what was streamed
//
// Picks an agent with tools so we exercise the full preview→execute→
// continue path. Prints the first few deltas with timestamps so a slow
// non-streaming bug would show as one big late chunk vs. many small
// early ones.

import 'dotenv/config';
import { runAgentWithToolsStream, type StreamEvent } from '../src/agents/loop.js';
import { ALL_AGENTS } from '../src/agents/index.js';

const AGENT = process.argv[2] || 'bakery-sales';
const MSG   = process.argv[3] || 'In one sentence, what does this platform do?';

(async () => {
  const cfg = ALL_AGENTS[AGENT];
  if (!cfg) { console.error(`unknown agent: ${AGENT}`); process.exit(2); }

  console.log(`[smoke] agent=${AGENT}  message="${MSG}"\n`);
  const t0 = Date.now();
  let firstDeltaMs = -1;
  let deltaCount = 0;
  let totalChars = 0;
  const toolNames: string[] = [];

  const final = await runAgentWithToolsStream(
    cfg,
    MSG,
    [],
    'smoke-user',
    (e: StreamEvent) => {
      const ms = Date.now() - t0;
      if (e.type === 'text_delta') {
        if (firstDeltaMs < 0) {
          firstDeltaMs = ms;
          console.log(`[${ms.toString().padStart(5)}ms] FIRST DELTA: "${e.delta.slice(0, 60)}"`);
        }
        deltaCount++;
        totalChars += e.delta.length;
      } else if (e.type === 'tool_start') {
        console.log(`[${ms.toString().padStart(5)}ms] TOOL_START   ${e.name}(${JSON.stringify(e.input).slice(0, 80)})`);
        toolNames.push(e.name);
      } else if (e.type === 'tool_end') {
        console.log(`[${ms.toString().padStart(5)}ms] TOOL_END     ${e.name}${e.error ? ' ERROR ' + e.error : ''}`);
      } else if (e.type === 'correction') {
        console.log(`[${ms.toString().padStart(5)}ms] CORRECTION   ${e.reason}`);
      }
    },
  );

  const totalMs = Date.now() - t0;
  console.log('\n' + '─'.repeat(70));
  console.log(`first_delta:    ${firstDeltaMs}ms`);
  console.log(`total_time:     ${totalMs}ms`);
  console.log(`text_deltas:    ${deltaCount}  (${totalChars} chars total)`);
  console.log(`tool_calls:     ${toolNames.length}${toolNames.length ? ' [' + toolNames.join(', ') + ']' : ''}`);
  console.log(`final_length:   ${final.length} chars`);
  console.log(`avg_chunk:      ${deltaCount > 0 ? (totalChars / deltaCount).toFixed(1) : 'n/a'} chars`);
  console.log('─'.repeat(70));
  console.log('\nFinal text (first 200 chars):');
  console.log(final.slice(0, 200) + (final.length > 200 ? '…' : ''));

  // Sanity: final text equals concatenation of streamed deltas.
  if (final.length !== totalChars) {
    console.warn(`\n⚠ length mismatch: final=${final.length} streamed=${totalChars} — partial drop?`);
  } else {
    console.log('\n✓ Streamed deltas match final text length');
  }
})().catch(e => { console.error('FATAL:', e?.message ?? e); process.exit(1); });
