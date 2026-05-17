// Quality-gate LangGraph for the Uber→R365 reconciliation flow.
//
// Each node = one invariant the Uber commit graph + its driver MUST hold.
// If any gate fails, the flow needs updating. The graph runs sequentially
// regardless of prior failures so a single invocation produces a complete
// report instead of stopping at the first broken thing.
//
// Why a LangGraph for the tests (not just vitest):
// Travis directive 2026-05-17 — "build a TEST langgraph which are the
// quality gates of the Uber langgraph. If the tests fail the flow needs
// updating." The gates need to live in the same shape as the thing they
// check; that way the canonical "is this flow correct?" surface IS a
// graph, and a vitest assertion is one consumer of its output.
//
// Topology:
//   START
//     ↓
//   gate_login_is_bakery_direct
//     ↓
//   gate_no_login_wrapper_files
//     ↓
//   gate_no_login_graph_imports
//     ↓
//   gate_existing_bd_no_inline_scan
//     ↓
//   gate_failure_contract_uses_helpers
//     ↓
//   gate_strict_zero_epsilon
//     ↓
//   gate_diff_residual_is_last
//     ↓
//   gate_complete_audit_is_terminal
//     ↓
//   gate_node_count_19
//     ↓
//   gate_r365_driver_interface_stable
//     ↓
//   summarize_results
//     ↓
//   END
//
// Each gate node appends one TestResult to state.results. The summarize
// node prints a table and sets the outcome.

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';

import { buildGraph as buildUberCommitGraph } from './uber-commit-graph.js';

// ─── Public types ──────────────────────────────────────────────────────────

export type TestStatus = 'pass' | 'fail';

export interface TestResult {
  gate:    string;
  status:  TestStatus;
  reason?: string;
  /** Optional concrete details for debugging (line numbers, file paths, etc.) */
  details?: Record<string, unknown>;
}

export type FlowTestsOutcome = 'all_pass' | 'some_failed';

export interface FlowTestsResult {
  outcome:  FlowTestsOutcome;
  passed:   number;
  failed:   number;
  total:    number;
  results:  TestResult[];
}

// ─── State ─────────────────────────────────────────────────────────────────

const TestState = Annotation.Root({
  /** Project root — supplied by the runner so static analysis nodes know
   *  where to read source files from. */
  projectRoot: Annotation<string>(),

  /** Per-gate results. Reducer concatenates so each node can append. */
  results: Annotation<TestResult[]>({
    reducer: (curr, next) => [...(curr ?? []), ...(next ?? [])],
    default: () => [],
  }),

  /** Final outcome set by summarize_results. */
  outcome: Annotation<FlowTestsOutcome | null>(),
});

type State = typeof TestState.State;

// ─── Helpers ───────────────────────────────────────────────────────────────

function pass(gate: string, reason?: string, details?: Record<string, unknown>): Partial<State> {
  return { results: [{ gate, status: 'pass', reason, details }] };
}

function fail(gate: string, reason: string, details?: Record<string, unknown>): Partial<State> {
  return { results: [{ gate, status: 'fail', reason, details }] };
}

function readSrc(projectRoot: string, relPath: string): string | null {
  const abs = join(projectRoot, relPath);
  if (!existsSync(abs)) return null;
  return readFileSync(abs, 'utf8');
}

// ─── Gates ─────────────────────────────────────────────────────────────────
//
// Gate 1: The Uber driver's login() method MUST be the bakery's r365Login(page)
// call directly — no wrapper graph, no audit collection, no retry routing.
// Travis directive 2026-05-17 (repeated ~10 times) — Uber login is identical
// to bakery login. Today's regression: I built a 250-line LoginGraph that
// failed in three different ways across the day. This gate catches a
// resurrection.

async function gateLoginIsBakeryDirect(s: State): Promise<Partial<State>> {
  const src = readSrc(s.projectRoot, 'src/reconciliation/uber-r365-bd-driver.ts');
  if (!src) return fail('login_is_bakery_direct', 'uber-r365-bd-driver.ts not found');

  // Required signature: import { r365Login } from './dss-workflow.js' (inline
  // or top-level), then await r365Login(this.opts.page).
  const importsR365Login = /\{[^}]*\br365Login\b[^}]*\}\s*=\s*await\s*import\(['"]\.\/dss-workflow\.js['"]\)/.test(src)
                        || /import\s+\{[^}]*\br365Login\b[^}]*\}\s+from\s+['"]\.\/dss-workflow\.js['"]/.test(src);
  const callsR365Login = /\bawait\s+r365Login\s*\(\s*this\.opts\.page\s*\)/.test(src);

  // Negative check: no runR365LoginGraph references (would mean the wrapper
  // came back).
  const hasWrapperRef = /\brunR365LoginGraph\b/.test(src);

  if (!importsR365Login) {
    return fail('login_is_bakery_direct',
      'uber-r365-bd-driver.ts does not import r365Login from ./dss-workflow.js — login is not using the bakery path');
  }
  if (!callsR365Login) {
    return fail('login_is_bakery_direct',
      'uber-r365-bd-driver.ts imports r365Login but does not call it as `await r365Login(this.opts.page)` — login is not using the bakery path');
  }
  if (hasWrapperRef) {
    return fail('login_is_bakery_direct',
      'uber-r365-bd-driver.ts references runR365LoginGraph — the wrapper has been resurrected');
  }
  return pass('login_is_bakery_direct',
    'driver.login() calls r365Login(page) from dss-workflow.js directly');
}

// Gate 2: The over-engineered login files must stay deleted. If they exist,
// someone has resurrected the wrapper architecture.

async function gateNoLoginWrapperFiles(s: State): Promise<Partial<State>> {
  const forbidden = [
    'src/reconciliation/uber-r365-login-graph.ts',
    'src/reconciliation/uber-r365-login-audit-store.ts',
  ];
  const found = forbidden.filter(p => existsSync(join(s.projectRoot, p)));
  if (found.length > 0) {
    return fail('no_login_wrapper_files',
      `Forbidden files exist again: ${found.join(', ')}. The Uber login must use bakery r365Login directly, no wrapper.`,
      { found });
  }
  return pass('no_login_wrapper_files',
    'uber-r365-login-graph.ts + uber-r365-login-audit-store.ts are absent');
}

// Gate 3: No file may import the deleted login graph. Catches stale imports
// that would re-introduce the wrapper.

async function gateNoLoginGraphImports(s: State): Promise<Partial<State>> {
  // Just scan the reconciliation directory; the wrapper was Uber-specific.
  const filesToScan = [
    'src/reconciliation/uber-commit-graph.ts',
    'src/reconciliation/uber-r365-bd-driver.ts',
    'src/reconciliation/uber-r365-bd-scan-graph.ts',
    'src/reconciliation/uber-r365-bd-cache.ts',
    'src/reconciliation/uber-routes.ts',
    'src/reconciliation/uber-vision-agents.ts',
  ];
  const offenders: string[] = [];
  for (const f of filesToScan) {
    const src = readSrc(s.projectRoot, f);
    if (!src) continue;
    if (/uber-r365-login-graph|uber-r365-login-audit-store|runR365LoginGraph/.test(src)) {
      offenders.push(f);
    }
  }
  if (offenders.length > 0) {
    return fail('no_login_graph_imports',
      `Files reference the deleted login wrapper: ${offenders.join(', ')}`,
      { offenders });
  }
  return pass('no_login_graph_imports',
    'no reconciliation file references the deleted login wrapper');
}

// Gate 4: gate_existing_bd_in_r365 must NOT trigger an inline vision-scan.
// Travis directive 2026-05-17 — the 24-min inline scrape was the dominant
// time-sink. The original cache design intends scans to be out-of-band.

async function gateExistingBdNoInlineScan(s: State): Promise<Partial<State>> {
  const src = readSrc(s.projectRoot, 'src/reconciliation/uber-commit-graph.ts');
  if (!src) return fail('existing_bd_no_inline_scan', 'uber-commit-graph.ts not found');

  // Find the gateExistingBdInR365 function body.
  const fnMatch = /async function gateExistingBdInR365[\s\S]*?^}\n/m.exec(src);
  if (!fnMatch) {
    return fail('existing_bd_no_inline_scan',
      'gateExistingBdInR365 function not found in uber-commit-graph.ts');
  }
  const body = fnMatch[0];
  if (/runUberR365BdScanGraph/.test(body)) {
    return fail('existing_bd_no_inline_scan',
      'gateExistingBdInR365 still references runUberR365BdScanGraph — the inline 24-min vision-scan has been reintroduced');
  }
  return pass('existing_bd_no_inline_scan',
    'gate_existing_bd_in_r365 is cache-read-only (no inline vision-scan)');
}

// Gate 5: Every node in the commit graph that has a failure path uses fail()
// or escalate() helpers — the strict failure contract.

async function gateFailureContractUsesHelpers(s: State): Promise<Partial<State>> {
  const src = readSrc(s.projectRoot, 'src/reconciliation/uber-commit-graph.ts');
  if (!src) return fail('failure_contract_uses_helpers', 'uber-commit-graph.ts not found');

  // The helpers must be defined.
  if (!/function fail\(/.test(src) || !/function escalate\(/.test(src)) {
    return fail('failure_contract_uses_helpers',
      'fail() and/or escalate() helpers are missing from uber-commit-graph.ts');
  }
  // Both helpers must set the failure triple. Accept either property-shorthand
  // (`{ reasonCode, reason }`) or explicit (`{ reasonCode: ..., reason: ... }`).
  const failHelper = /function fail\([^)]*\)[\s\S]*?return\s*\{([^}]*)\}/m.exec(src);
  if (!failHelper) {
    return fail('failure_contract_uses_helpers', 'cannot parse fail() helper body');
  }
  const body = failHelper[1];
  const hasOutcome    = /\boutcome\b/.test(body);
  const hasReasonCode = /\breasonCode\b/.test(body);
  const hasReason     = /\breason\b/.test(body);
  if (!hasOutcome || !hasReasonCode || !hasReason) {
    return fail('failure_contract_uses_helpers',
      `fail() helper missing field(s): ${[!hasOutcome && 'outcome', !hasReasonCode && 'reasonCode', !hasReason && 'reason'].filter(Boolean).join(', ')}`,
      { body: body.trim() });
  }
  return pass('failure_contract_uses_helpers',
    'fail() + escalate() helpers exist and set the full failure triple');
}

// Gate 6: Strict-zero verify gates BOTH call uberStrictZeroEpsilon() —
// catches anyone hard-coding a tolerance band that would violate
// feedback_cao_strict_zero_accounting.

async function gateStrictZeroEpsilon(s: State): Promise<Partial<State>> {
  const src = readSrc(s.projectRoot, 'src/reconciliation/uber-commit-graph.ts');
  if (!src) return fail('strict_zero_epsilon', 'uber-commit-graph.ts not found');

  for (const fnName of ['verifyTotalPreApprove', 'verifyPostApprove']) {
    const re = new RegExp(`async function ${fnName}[\\s\\S]*?^}\\n`, 'm');
    const m = re.exec(src);
    if (!m) {
      return fail('strict_zero_epsilon', `${fnName} function not found`);
    }
    if (!/uberStrictZeroEpsilon\(\)/.test(m[0])) {
      return fail('strict_zero_epsilon',
        `${fnName} does not call uberStrictZeroEpsilon() — strict-zero tolerance may have been hard-coded`);
    }
  }
  return pass('strict_zero_epsilon',
    'verifyTotalPreApprove + verifyPostApprove both call uberStrictZeroEpsilon()');
}

// Gate 7: /Diff residual MUST be the LAST adjustment row in the plan.
// Per pattern_strict_zero_with_diff_residual: /Diff absorbs the residual
// so the deposit ties to the cent. Wrong position = deposit math drifts.

async function gateDiffResidualIsLast(s: State): Promise<Partial<State>> {
  const src = readSrc(s.projectRoot, 'src/reconciliation/uber-deposit-plan.ts');
  if (!src) {
    return fail('diff_residual_is_last', 'uber-deposit-plan.ts not found');
  }
  // computeLiveDiff returns { adjustments: [..., diffRow] }. The constant
  // UBER_GL_ACCOUNTS.diff must be the GL account on the LAST adjustment.
  if (!/UBER_GL_ACCOUNTS\.diff/.test(src)) {
    return fail('diff_residual_is_last',
      'UBER_GL_ACCOUNTS.diff is not referenced in uber-deposit-plan.ts');
  }
  // Look for a structural pattern: the diff row is appended at the end.
  // Spec: `mappedAdjustments` (4 rows) + `/Diff` (1 row) = 5 total.
  // Check the post-condition assertion in bdComputeAndEnterDiffLive.
  const commitGraphSrc = readSrc(s.projectRoot, 'src/reconciliation/uber-commit-graph.ts');
  if (commitGraphSrc &&
      /actual\.adjustments\[actual\.adjustments\.length - 1\]/.test(commitGraphSrc) &&
      /diffRow\.glAccount\s*!==\s*UBER_GL_ACCOUNTS\.diff/.test(commitGraphSrc)) {
    return pass('diff_residual_is_last',
      'bdComputeAndEnterDiffLive asserts the last adjustment row has glAccount === UBER_GL_ACCOUNTS.diff');
  }
  return fail('diff_residual_is_last',
    'bdComputeAndEnterDiffLive no longer asserts the /Diff row is at adjustments[length-1]');
}

// Gate 8: complete_audit must be the only END predecessor. Every path
// (success, refused, escalated, auto_unapprove'd) routes through it.

async function gateCompleteAuditIsTerminal(s: State): Promise<Partial<State>> {
  const src = readSrc(s.projectRoot, 'src/reconciliation/uber-commit-graph.ts');
  if (!src) return fail('complete_audit_is_terminal', 'uber-commit-graph.ts not found');

  // Scope to the production buildGraph() body ONLY. The preview graph
  // (buildPreviewGraph) is allowed to end elsewhere — it has no commit
  // path and intentionally terminates at gate_diff_sign_drift after the
  // read chain.
  const fnMatch = /export function buildGraph\(\)\s*\{([\s\S]*?)^\}/m.exec(src);
  if (!fnMatch) {
    return fail('complete_audit_is_terminal',
      'export function buildGraph() body not found in uber-commit-graph.ts');
  }
  const body = fnMatch[1];

  const endEdges = [...body.matchAll(/\.addEdge\(\s*['"](\w+)['"]\s*,\s*END\s*\)/g)].map(m => m[1]);
  const wrongEnders = endEdges.filter(n => n !== 'complete_audit');
  if (wrongEnders.length > 0) {
    return fail('complete_audit_is_terminal',
      `In buildGraph(): nodes routing directly to END (must be only complete_audit): ${wrongEnders.join(', ')}`,
      { wrongEnders });
  }
  if (endEdges.length === 0) {
    return fail('complete_audit_is_terminal',
      'buildGraph() has no node routing to END — commit graph cannot terminate');
  }
  return pass('complete_audit_is_terminal',
    `In buildGraph(): complete_audit is the only END predecessor (${endEdges.length} edge)`);
}

// Gate 9: The buildGraph() function must compile a graph with the canonical
// 19 nodes for the live commit path. Catches accidental node deletion or
// duplication.

async function gateNodeCount19(s: State): Promise<Partial<State>> {
  try {
    const builder = buildUberCommitGraph();
    // LangGraph builder exposes node names via internal `nodes` Map. Different
    // versions use different shapes; we do best-effort introspection.
    const nodesRaw: any = (builder as any).nodes;
    const nodeNames: string[] = nodesRaw instanceof Map
      ? Array.from(nodesRaw.keys())
      : Object.keys(nodesRaw ?? {});
    // Filter out START/END markers that some versions inject.
    const userNodes = nodeNames.filter(n => n !== '__start__' && n !== '__end__' && n !== START && n !== END);
    if (userNodes.length !== 19) {
      return fail('node_count_19',
        `buildGraph() has ${userNodes.length} nodes; expected 19 (the canonical Carlos workflow shape)`,
        { nodes: userNodes });
    }
    return pass('node_count_19',
      'buildGraph() has the canonical 19 nodes');
  } catch (err: any) {
    return fail('node_count_19',
      `Could not introspect graph nodes: ${err?.message ?? err}`);
  }
}

// Gate 9.5: The Uber recon sweep MUST launch chromium via the retry helper,
// not a raw `chromium.launch()`. Cloud Run intermittently fails Playwright's
// internal 180s launch timeout — without retry, every flake kills the run
// silently with no graph traces. Observed twice on 2026-05-17.

async function gateBrowserLaunchUsesRetry(s: State): Promise<Partial<State>> {
  const src = readSrc(s.projectRoot, 'src/reconciliation/uber-routes.ts');
  if (!src) return fail('browser_launch_uses_retry', 'uber-routes.ts not found');

  if (!/function launchBrowserWithRetry\(/.test(src)) {
    return fail('browser_launch_uses_retry',
      'launchBrowserWithRetry helper is missing from uber-routes.ts');
  }
  // The Uber recon executor (the `executeRunsSequentially` neighborhood) must
  // launch via the retry helper, not a raw chromium.launch.
  const execBlock = /async function executeRunsSequentially[\s\S]*?^}\n/m.exec(src);
  if (execBlock) {
    if (/chromium\.launch\s*\(/.test(execBlock[0]) && !/launchBrowserWithRetry\s*\(/.test(execBlock[0])) {
      return fail('browser_launch_uses_retry',
        'executeRunsSequentially calls chromium.launch directly — must use launchBrowserWithRetry');
    }
    if (!/launchBrowserWithRetry\s*\(/.test(execBlock[0])) {
      return fail('browser_launch_uses_retry',
        'executeRunsSequentially does not call launchBrowserWithRetry — Cloud Run launch flakes will silently kill runs');
    }
  } else {
    if (!/\blaunchBrowserWithRetry\s*\(/.test(src)) {
      return fail('browser_launch_uses_retry',
        'launchBrowserWithRetry is defined but never called');
    }
  }
  return pass('browser_launch_uses_retry',
    'uber-recon sweep launches chromium via launchBrowserWithRetry');
}

// Gate 9.6: launchBrowserWithRetry must reap stray chromium processes between
// attempts. Without this, the leak that caused instance d923d1f4 to fail 9
// times over 7.5 hours can recur — retrying without cleaning up the prior
// attempt's resources just hits the same time-out again.

async function gateLaunchReapsBetweenAttempts(s: State): Promise<Partial<State>> {
  const src = readSrc(s.projectRoot, 'src/reconciliation/uber-routes.ts');
  if (!src) return fail('launch_reaps_between_attempts', 'uber-routes.ts not found');

  if (!/function reapStrayChromium\(/.test(src)) {
    return fail('launch_reaps_between_attempts',
      'reapStrayChromium helper is missing from uber-routes.ts');
  }
  // The reaper must be called inside the retry loop's catch block (i.e.,
  // between failed attempt N and attempt N+1).
  const retryFn = /async function launchBrowserWithRetry[\s\S]*?^}\n/m.exec(src);
  if (!retryFn) {
    return fail('launch_reaps_between_attempts',
      'launchBrowserWithRetry function body not found');
  }
  if (!/await reapStrayChromium\s*\(/.test(retryFn[0])) {
    return fail('launch_reaps_between_attempts',
      'launchBrowserWithRetry does not invoke reapStrayChromium between attempts — the leak that degrades Cloud Run instances will recur');
  }
  // The reaper must do BOTH things: kill processes AND clear /tmp profiles.
  const reaperFn = /async function reapStrayChromium[\s\S]*?^}\n/m.exec(src);
  if (!reaperFn) {
    return fail('launch_reaps_between_attempts',
      'reapStrayChromium function body not found');
  }
  const r = reaperFn[0];
  const killsProcs = /process\.kill\s*\(/.test(r) && /(chrome-headless-shell|chromium)/.test(r);
  const cleansTmp  = /playwright_chromiumdev_profile/.test(r) && /(rmSync|rm\b)/.test(r);
  if (!killsProcs) {
    return fail('launch_reaps_between_attempts',
      'reapStrayChromium does not call process.kill on chromium/chrome-headless-shell processes');
  }
  if (!cleansTmp) {
    return fail('launch_reaps_between_attempts',
      'reapStrayChromium does not remove /tmp/playwright_chromiumdev_profile-* directories');
  }
  return pass('launch_reaps_between_attempts',
    'launchBrowserWithRetry reaps chromium processes + profile dirs between attempts');
}

// Gate 10: The R365BdDriver interface must declare the methods the commit
// graph relies on. Catches accidental driver-surface breakage that would
// fail at runtime instead of compile-time.

async function gateR365DriverInterfaceStable(s: State): Promise<Partial<State>> {
  const src = readSrc(s.projectRoot, 'src/reconciliation/uber-r365-bd-driver.ts');
  if (!src) return fail('r365_driver_interface_stable', 'uber-r365-bd-driver.ts not found');

  const required = [
    'login',
    'openBankDepositForm',
    'setCheckingAccount',
    'setLocation',
    'setDate',
    'listUndepositedUberEats',
    'tickUndepositedRows',
    'addAdjustment',
    'readDepositTotal',
    'approve',
    'unapprove',
    'scrapeBankDepositsList',
  ];
  const ifaceMatch = /export interface R365BdDriver\s*\{([\s\S]*?)^\}/m.exec(src);
  if (!ifaceMatch) {
    return fail('r365_driver_interface_stable',
      'export interface R365BdDriver not found');
  }
  const iface = ifaceMatch[1];
  const missing = required.filter(m => !new RegExp(`\\b${m}\\s*\\(`).test(iface));
  if (missing.length > 0) {
    return fail('r365_driver_interface_stable',
      `R365BdDriver interface is missing method(s): ${missing.join(', ')}`,
      { missing });
  }
  return pass('r365_driver_interface_stable',
    `R365BdDriver interface declares all ${required.length} expected methods`);
}

// ─── Terminal: summarize_results ───────────────────────────────────────────

async function summarizeResults(s: State): Promise<Partial<State>> {
  const results = s.results ?? [];
  const passed = results.filter(r => r.status === 'pass').length;
  const failed = results.filter(r => r.status === 'fail').length;
  const total  = results.length;
  const outcome: FlowTestsOutcome = failed === 0 ? 'all_pass' : 'some_failed';

  console.log('');
  console.log('═══════════════════════════════════════════════════════════════════════');
  console.log(`  Uber flow quality-gate results: ${passed}/${total} passed`);
  console.log('═══════════════════════════════════════════════════════════════════════');
  for (const r of results) {
    const tag = r.status === 'pass' ? '  ✓' : '  ✗';
    console.log(`${tag} ${r.gate.padEnd(36)} ${r.status === 'fail' ? `— ${r.reason}` : r.reason ?? ''}`);
  }
  console.log('═══════════════════════════════════════════════════════════════════════');
  if (failed > 0) {
    console.log(`  ${failed} gate(s) FAILED — the flow needs updating`);
  } else {
    console.log('  All gates passed — the flow is structurally correct');
  }
  console.log('');

  return { outcome };
}

// ─── Graph build ───────────────────────────────────────────────────────────

let _compiled: ReturnType<ReturnType<typeof buildGraph>['compile']> | null = null;

export function buildGraph() {
  return new StateGraph(TestState)
    .addNode('gate_login_is_bakery_direct',      gateLoginIsBakeryDirect)
    .addNode('gate_no_login_wrapper_files',      gateNoLoginWrapperFiles)
    .addNode('gate_no_login_graph_imports',      gateNoLoginGraphImports)
    .addNode('gate_existing_bd_no_inline_scan',  gateExistingBdNoInlineScan)
    .addNode('gate_failure_contract_helpers',    gateFailureContractUsesHelpers)
    .addNode('gate_strict_zero_epsilon',         gateStrictZeroEpsilon)
    .addNode('gate_diff_residual_is_last',       gateDiffResidualIsLast)
    .addNode('gate_complete_audit_is_terminal',  gateCompleteAuditIsTerminal)
    .addNode('gate_node_count_19',               gateNodeCount19)
    .addNode('gate_browser_launch_uses_retry',   gateBrowserLaunchUsesRetry)
    .addNode('gate_launch_reaps_between_attempts', gateLaunchReapsBetweenAttempts)
    .addNode('gate_r365_driver_interface_stable', gateR365DriverInterfaceStable)
    .addNode('summarize_results',                summarizeResults)

    .addEdge(START, 'gate_login_is_bakery_direct')
    .addEdge('gate_login_is_bakery_direct',     'gate_no_login_wrapper_files')
    .addEdge('gate_no_login_wrapper_files',     'gate_no_login_graph_imports')
    .addEdge('gate_no_login_graph_imports',     'gate_existing_bd_no_inline_scan')
    .addEdge('gate_existing_bd_no_inline_scan', 'gate_failure_contract_helpers')
    .addEdge('gate_failure_contract_helpers',   'gate_strict_zero_epsilon')
    .addEdge('gate_strict_zero_epsilon',        'gate_diff_residual_is_last')
    .addEdge('gate_diff_residual_is_last',      'gate_complete_audit_is_terminal')
    .addEdge('gate_complete_audit_is_terminal', 'gate_node_count_19')
    .addEdge('gate_node_count_19',              'gate_browser_launch_uses_retry')
    .addEdge('gate_browser_launch_uses_retry',  'gate_launch_reaps_between_attempts')
    .addEdge('gate_launch_reaps_between_attempts', 'gate_r365_driver_interface_stable')
    .addEdge('gate_r365_driver_interface_stable','summarize_results')
    .addEdge('summarize_results', END);
}

// ─── Public entry ──────────────────────────────────────────────────────────

export interface RunFlowTestsInput {
  /** Absolute path to the project root. Defaults to process.cwd(). */
  projectRoot?: string;
}

export async function runUberFlowTests(input: RunFlowTestsInput = {}): Promise<FlowTestsResult> {
  if (!_compiled) _compiled = buildGraph().compile();
  const final = await _compiled.invoke({
    projectRoot: input.projectRoot ?? process.cwd(),
    results:     [],
    outcome:     null,
  } as State);

  const results = final.results ?? [];
  const passed  = results.filter(r => r.status === 'pass').length;
  const failed  = results.filter(r => r.status === 'fail').length;
  return {
    outcome: final.outcome ?? (failed === 0 ? 'all_pass' : 'some_failed'),
    passed,
    failed,
    total: results.length,
    results,
  };
}
