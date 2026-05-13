// Render the compiled dss-commit-graph to inspectable artefacts.
//
//   docs/dss-commit-graph.mmd  — Mermaid source (paste into any
//                                Markdown viewer or mermaid.live)
//   docs/dss-commit-graph.md   — Markdown wrapper with the same
//                                source rendered inline
//   docs/dss-commit-graph.png  — optional, only if mermaid.ink is
//                                reachable; logs a warning otherwise
//
// Run:
//   npx tsx scripts/draw-dss-commit-graph.ts

import { writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';

// Import the graph builder. Note: it's not exported directly, so we
// access it via the runDSSCommitGraph re-compile path. The compiled
// graph exposes getGraph() which has draw methods.
import { StateGraph, Annotation, START, END } from '@langchain/langgraph';

async function main() {
  // Re-import the source module to get a compiled instance. The
  // graph module compiles lazily on first invoke, but we need it
  // built without invoking. Easiest: replicate the builder shape.
  //
  // The graph file doesn't export buildGraph(), so we trigger the
  // compile path by importing + calling a tiny helper. We add the
  // helper inline below for portability.
  const { buildGraph } = await import('../src/reconciliation/dss-commit-graph.js');
  const compiled = buildGraph().compile();
  const g = compiled.getGraph();

  const mermaid = g.drawMermaid();
  const outDir  = resolve('docs');
  await mkdir(outDir, { recursive: true });
  const mmdPath = resolve(outDir, 'dss-commit-graph.mmd');
  const mdPath  = resolve(outDir, 'dss-commit-graph.md');
  await writeFile(mmdPath, mermaid, 'utf8');

  const md = [
    '# DSS Commit Graph — visual',
    '',
    `_Generated ${new Date().toISOString()} from \`buildGraphForInspection()\` in src/reconciliation/dss-commit-graph-inspect.ts._`,
    '',
    '```mermaid',
    mermaid.trimEnd(),
    '```',
    '',
    '## Node responsibilities',
    '',
    '| Node | Kind | What it does | Sets `outcome` if… |',
    '|---|---|---|---|',
    '| `run_gate`              | Precondition | Pure-check: isApprovable? Toast↔R365 net match, journal balanced, expected-cash agreement, etc. | gate refuses |',
    '| `diff_against_preview`  | Drift check  | When a preview bundle exists, diffs current commit-time diagnostics against the preview snapshot. | any field drifted |',
    '| `record_audit_pending`  | Audit open   | Inserts the pending dss_approval_attempts row. | Mongo insert failed |',
    '| `navigate_to_form`      | Page setup   | Playwright goto + iframe wait + dismiss blocking modals. | iframe absent |',
    '| `snapshot_pre`          | **QUALITY GATE** | Captures grid row + full journal line list BEFORE any mutation. | snapshot fetch failed |',
    '| `type_deposit`          | Mutate       | Vision agent types the expected deposit into the Deposit 1 Total field. | vision step failed |',
    '| `vision_approve`        | Mutate       | Vision agent clicks Approve. Fires Kendo dirty-check → journal Save handler. | vision step failed |',
    '| `verify_grid`           | Grid check   | Polls grid until Approved settles + checks strict-zero (totalDeposit ≈ typed; overShort ≈ 0). | status didn\'t flip |',
    '| `snapshot_post`         | **QUALITY GATE** | Captures grid + journal AFTER the change. | snapshot fetch failed |',
    '| `assert_invariants`     | **QUALITY GATE** | Pure: runs B1+B2+B3+C1+C2+C3+C4 over (pre, post, typedAmount). Routes to complete_audit on pass, auto_unapprove on any violation. | all invariants hold (saved) |',
    '| `auto_unapprove`        | Recovery     | probeUnapprove walks the row back. Books restored to pre-commit state. | always sets failed |',
    '| `complete_audit`        | Terminal     | Persists outcome to dss_approval_attempts with reasonCode + error message. | never (terminal) |',
    '',
    '## Invariants enforced by `assert_invariants`',
    '',
    '**Balance:**',
    '- **B1** — `journal_before` balanced (`debit ≈ credit`, half-cent ε)',
    '- **B2** — `journal_after` balanced',
    '- **B3** — `Δdebit ≈ Δcredit` (the change itself was balanced — preserves double-entry)',
    '',
    '**Consistency:**',
    '- **C1** — `grid_after.status == "Approved"`',
    '- **C2** — `grid_after.totalDeposit ≈ typedAmount`',
    '- **C3** — `grid_after.overShort ≈ 0` (strict-zero, no tolerance band)',
    '- **C4** — `journal_after` has a debit-side line `≈ typedAmount` on a **deposit-meaning** account (e.g. `14200 Undeposited Funds`), NOT on a shortage-meaning account (`47000 Tills Overage/Shortage`). The structural defense against phantom-shortage signatures.',
    '',
    '## How to view',
    '',
    '- VSCode/Cursor: open `dss-commit-graph.md` with a Markdown preview that supports Mermaid.',
    '- Web: paste `dss-commit-graph.mmd` into <https://mermaid.live/>.',
    '- Terminal: install `mermaid-cli` (`mmdc -i ... -o ...png`) or use the `.mmd` directly.',
  ].join('\n');
  await writeFile(mdPath, md, 'utf8');

  // Optional: try to render PNG via mermaid.ink. Best-effort.
  try {
    const png = await compiled.getGraph().drawMermaidPng();
    const buf = Buffer.from(await png.arrayBuffer());
    await writeFile(resolve(outDir, 'dss-commit-graph.png'), buf);
    console.log(`[draw] PNG: ${resolve(outDir, 'dss-commit-graph.png')}`);
  } catch (err: any) {
    console.warn(`[draw] PNG render skipped: ${err?.message ?? err}`);
  }

  console.log(`[draw] Mermaid: ${mmdPath}`);
  console.log(`[draw] Markdown: ${mdPath}`);

  // Also dump to stdout for quick inspection.
  console.log('');
  console.log('--- Mermaid source ---');
  console.log(mermaid);
}

main().catch((err) => { console.error(err?.stack ?? err); process.exit(1); });
// Silence unused-import warning (we may need these symbols when extending).
void StateGraph; void Annotation; void START; void END;
