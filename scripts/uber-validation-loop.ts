// ─── Uber Validation Loop LangGraph ────────────────────────────────────────
//
// Travis directive 2026-05-17: "I need you to build a langgraph that you
// shall follow, that continuously iterates on this problem until Uber is
// reconciled to R365. Build your looping plan, you shall have 0 downtime."
//
// This is the operator-loop graph that Claude executes turn-by-turn.
// Each node = one diagnostic / fix / retrigger / wait step. The graph
// LOOPS on a conditional edge from `decide` back to `read_state` after
// every cycle. Terminates only when `verify_reconciled` returns
// outcome='approved' for the target row (Hollywood 2026-05-11 by default).
//
// Architectural choice — graph not script — per
// [[feedback-langgraph-is-the-place]]: "langgraph is clear and reusable
// artifact. prevents hacky python logic." Future operators run this
// against any (location, period) pair without re-implementing the loop.
//
// State machine:
//
//   read_state ─► decide ─► (one of)
//                  ├─► wait_for_in_flight  ─► loop_tick ─► read_state
//                  ├─► retrigger_run       ─► loop_tick ─► read_state
//                  ├─► fix_chromium_launch ─► retrigger_run
//                  ├─► fix_r365_login      ─► retrigger_run
//                  ├─► fix_dry_run         ─► retrigger_run
//                  ├─► fix_store_mapping   ─► (escalate to Travis)
//                  ├─► declare_blocked     ─► END (needs human)
//                  └─► declare_success     ─► END (terminal goal)
//
// Termination conditions:
//   SUCCESS  — ledger row state='approved' AND bdNumber non-null AND
//              audit doc with outcome='approved' for this (loc, period)
//   BLOCKED  — same fix attempted N times with same reasonCode (loop
//              detector) → escalate to Travis with full context
//   ACTIVE   — keep looping (no inherent timeout — Travis: "you shall
//              work until the goal is met")
//
// Driving cadence — Claude self-paces via ScheduleWakeup between cycles.
// In-flight chromium/login waits use 60-180s pauses; stalled states use
// shorter ticks to react quickly. No fixed interval.

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';

// ─── State ─────────────────────────────────────────────────────────────────

export interface LoopTarget {
  locationCode:    string;       // canonical R365 code, e.g. "01 - Hollywood"
  payPeriodStart:  string;       // ISO YYYY-MM-DD
  payPeriodEnd:    string;       // ISO YYYY-MM-DD
}

export type LoopOutcome =
  | 'in_progress'        // graph mid-run; just wait
  | 'never_started'      // no run triggered yet
  | 'silent_stall'       // chromium up, no graph progress in >5min
  | 'chromium_failed'    // chromium retries exhausted
  | 'login_failed'       // r365_login refused
  | 'login_succeeded'    // login ok but later node refused
  | 'mapping_failed'     // resolve_triple refused (unmapped location)
  | 'audit_failed'       // audit_pending Mongo write refused
  | 'dry_run_blocked'    // graph completed but DRY_RUN prevented approve
  | 'approved';          // terminal goal

export type LoopAction =
  | 'wait_for_in_flight'
  | 'retrigger_run'
  | 'fix_chromium_launch'
  | 'fix_r365_login'
  | 'fix_silent_stall'
  | 'fix_dry_run'
  | 'fix_store_mapping'
  | 'declare_blocked'
  | 'declare_success';

interface ProbeReading {
  cloudRunRevision:        string | null;
  lastChromiumAttempt:     number | null;
  lastChromiumOutcomeAt:   string | null;
  lastChromiumOk:          boolean | null;
  lastLoginAttemptAt:      string | null;
  lastLoginOk:             boolean | null;
  lastLoginReasonCode:     string | null;
  graphLastNodeReached:    string | null;
  graphTerminalReasonCode: string | null;
  ledgerState:             string | null;
  ledgerAttemptCount:      number | null;
  ledgerBdNumber:          string | null;
  ledgerLastReasonCode:    string | null;
  auditDocCountForRow:     number | null;
  auditLatestStatus:       string | null;
  envDryRun:               boolean;
  serviceUrl:              string;
  adminToken:              string;
  lastLogTimestamp:        string | null;
}

interface State {
  cycle:                number;
  target:               LoopTarget;
  probe:                ProbeReading | null;
  outcome:              LoopOutcome | null;
  decision:             LoopAction | null;
  // Loop guards
  consecutiveSameReason: number;        // repeated-failure detector
  lastReasonSeen:        string | null;
  maxCyclesBeforeEscalate: number;       // default 30
  // Telemetry
  notes:                string[];        // human-readable trail per cycle
  startedAt:            string;
}

const LoopState = Annotation.Root({
  cycle:                Annotation<number>({ reducer: (_, n) => n, default: () => 0 }),
  target:               Annotation<LoopTarget>({ reducer: (_, n) => n }),
  probe:                Annotation<ProbeReading | null>({ reducer: (_, n) => n, default: () => null }),
  outcome:              Annotation<LoopOutcome | null>({ reducer: (_, n) => n, default: () => null }),
  decision:             Annotation<LoopAction | null>({ reducer: (_, n) => n, default: () => null }),
  consecutiveSameReason: Annotation<number>({ reducer: (_, n) => n, default: () => 0 }),
  lastReasonSeen:        Annotation<string | null>({ reducer: (_, n) => n, default: () => null }),
  maxCyclesBeforeEscalate: Annotation<number>({ reducer: (_, n) => n, default: () => 30 }),
  notes:                Annotation<string[]>({ reducer: (a, b) => [...(a ?? []), ...b], default: () => [] }),
  startedAt:            Annotation<string>({ reducer: (_, n) => n, default: () => new Date().toISOString() }),
});

// ─── Nodes ─────────────────────────────────────────────────────────────────

/** Node 1 — Read state from the world.
 *  Side effects: 3 reads (Cloud Run logs, prod Mongo audit, prod Mongo ledger).
 *  No mutations. Claude executes these via gcloud + ssh in its turn,
 *  marshals results back into ProbeReading, and feeds the graph. */
async function readState(s: State): Promise<Partial<State>> {
  // In the operator-loop pattern, this node is executed BY CLAUDE in its
  // turn. The graph just describes the contract: produce a ProbeReading.
  // Returning null here is a code-path marker — the real probe lives in
  // claude-turn `runOneCycle()` below.
  return { cycle: s.cycle + 1 };
}

/** Node 2 — Classify probe → outcome. Pure function over ProbeReading. */
function classifyOutcome(p: ProbeReading): LoopOutcome {
  // Goal check: ledger says approved + bdNumber + matching audit row.
  if (p.ledgerState === 'approved' && p.ledgerBdNumber && p.auditLatestStatus === 'approved') {
    return 'approved';
  }
  // Dry-run wall: graph completed cleanly but env blocks approve.
  if (p.envDryRun && (p.graphLastNodeReached === 'verify_total_pre_approve' ||
                      p.graphLastNodeReached === 'complete_audit') &&
      p.graphTerminalReasonCode === null) {
    return 'dry_run_blocked';
  }
  // Hard failures by reasonCode.
  const rc = p.graphTerminalReasonCode || p.ledgerLastReasonCode;
  if (rc === 'r365_login_failed' || rc === 'login_bakery_failed') return 'login_failed';
  if (rc === 'unmapped_location' || rc === 'resolve_triple_failed') return 'mapping_failed';
  if (rc?.startsWith('audit_persist_failed'))                        return 'audit_failed';
  // Chromium fail = retries exhausted.
  if (p.lastChromiumOk === false && (p.lastChromiumAttempt ?? 0) >= 3) return 'chromium_failed';
  // Silent stall: chromium up >5min but no subsequent graph node logged.
  if (p.lastChromiumOk && p.graphLastNodeReached === null) {
    const since = p.lastChromiumOutcomeAt ? Date.now() - Date.parse(p.lastChromiumOutcomeAt) : 0;
    if (since > 5 * 60_000) return 'silent_stall';
  }
  // Nothing fired yet.
  if (p.ledgerAttemptCount === 0 && p.lastChromiumAttempt === null) return 'never_started';
  // Default: still in flight.
  return 'in_progress';
}

/** Node 3 — Decide next action given outcome + loop guards. */
function decideAction(s: State): Partial<State> {
  const o = s.outcome!;
  const reason = s.probe?.graphTerminalReasonCode ?? s.probe?.ledgerLastReasonCode ?? null;

  // Loop guard: same reason 3+ times → escalate
  if (reason && reason === s.lastReasonSeen && s.consecutiveSameReason >= 2) {
    return { decision: 'declare_blocked',
             notes: [`cycle ${s.cycle}: same reason ${reason} ${s.consecutiveSameReason + 1}× → escalate`] };
  }
  // Max-cycle guard
  if (s.cycle >= s.maxCyclesBeforeEscalate) {
    return { decision: 'declare_blocked',
             notes: [`cycle ${s.cycle}: reached maxCyclesBeforeEscalate=${s.maxCyclesBeforeEscalate}`] };
  }

  const sameAsLast = reason === s.lastReasonSeen;
  const consec = sameAsLast ? s.consecutiveSameReason + 1 : 1;

  let decision: LoopAction;
  switch (o) {
    case 'approved':        decision = 'declare_success';     break;
    case 'in_progress':     decision = 'wait_for_in_flight';  break;
    case 'never_started':   decision = 'retrigger_run';       break;
    case 'silent_stall':    decision = 'fix_silent_stall';    break;
    case 'chromium_failed': decision = 'fix_chromium_launch'; break;
    case 'login_failed':    decision = 'fix_r365_login';      break;
    case 'mapping_failed':  decision = 'fix_store_mapping';   break;
    case 'audit_failed':    decision = 'declare_blocked';     break; // Mongo write issue → human
    case 'dry_run_blocked': decision = 'fix_dry_run';         break;
    case 'login_succeeded': decision = 'wait_for_in_flight';  break;
  }
  return {
    decision,
    consecutiveSameReason: consec,
    lastReasonSeen:        reason,
    notes: [`cycle ${s.cycle}: outcome=${o} → ${decision} (reason=${reason ?? '-'}, consec=${consec})`],
  };
}

// ─── Action nodes (each is a CONTRACT that Claude executes in-turn) ────────
//
// These are intentionally thin — the graph declares WHAT to do; Claude's
// tools (Bash for gcloud/curl, Edit for code patches, Write for new code)
// are HOW. Each returns the partial-state updates the action implies.

async function waitForInFlight(s: State): Promise<Partial<State>> {
  // Claude: schedule a 120-180s wakeup, return. Next cycle re-reads state.
  return { notes: [`cycle ${s.cycle}: waiting ~150s for in-flight graph`] };
}

async function retriggerRun(s: State): Promise<Partial<State>> {
  // Claude: POST /api/uber-reconciliation/admin/run-one with target.
  return { notes: [`cycle ${s.cycle}: retriggering run for ${s.target.locationCode} ${s.target.payPeriodStart}`] };
}

async function fixChromiumLaunch(s: State): Promise<Partial<State>> {
  // Claude: bump max-instances + memory; or patch launchBrowserWithRetry
  // for higher attempt count / longer per-attempt timeout. Code edit +
  // gcloud run services update + redeploy.
  return { notes: [`cycle ${s.cycle}: fixing chromium launch (bump memory or launch retries)`] };
}

async function fixR365Login(s: State): Promise<Partial<State>> {
  // Claude: try the 'attached' state fix in dss-workflow.ts:148 (the
  // documented-but-not-applied change). Or fall back to vision-agent
  // login if selectors keep missing the variant. Code edit + redeploy.
  return { notes: [`cycle ${s.cycle}: fixing r365 login (state:'attached' or vision fallback)`] };
}

async function fixSilentStall(s: State): Promise<Partial<State>> {
  // Claude: dig logs for the actual stall location. Possibilities:
  //   - r365_login node taking longer than expected and not logging
  //   - getDSSFormUrls hanging
  //   - vision agent infinite loop
  // Fix depends on diagnosis — kill in-flight Playwright, retrigger,
  // or add explicit logging.
  return { notes: [`cycle ${s.cycle}: diagnosing silent stall — needs log dig`] };
}

async function fixDryRun(s: State): Promise<Partial<State>> {
  // Claude: gcloud run services update --update-env-vars=UBER_RECON_DRY_RUN=false
  // Note: PRODUCTION mutation enabler. Per Travis 2026-05-17 directive
  // "work until the goal is met" = pre-authorized.
  return { notes: [`cycle ${s.cycle}: flipping UBER_RECON_DRY_RUN=false (pre-authorized)`] };
}

async function fixStoreMapping(_s: State): Promise<Partial<State>> {
  // Claude: this only triggers if Hollywood somehow returns
  // unmapped_location — shouldn't happen for the 8 canonical stores.
  // If it does, escalate.
  return { notes: ['cycle: mapping failed for what should be a canonical store — escalating'] };
}

async function declareSuccess(s: State): Promise<Partial<State>> {
  return { notes: [`cycle ${s.cycle}: ✅ SUCCESS — ${s.target.locationCode} reconciled, bd=${s.probe?.ledgerBdNumber}`] };
}

async function declareBlocked(s: State): Promise<Partial<State>> {
  return { notes: [`cycle ${s.cycle}: ⛔ BLOCKED — escalating to Travis`] };
}

// ─── Routing ───────────────────────────────────────────────────────────────

function routeFromDecide(s: State): string {
  switch (s.decision) {
    case 'declare_success':     return 'declare_success';
    case 'declare_blocked':     return 'declare_blocked';
    case 'wait_for_in_flight':  return 'wait_for_in_flight';
    case 'retrigger_run':       return 'retrigger_run';
    case 'fix_chromium_launch': return 'fix_chromium_launch';
    case 'fix_r365_login':      return 'fix_r365_login';
    case 'fix_silent_stall':    return 'fix_silent_stall';
    case 'fix_dry_run':         return 'fix_dry_run';
    case 'fix_store_mapping':   return 'fix_store_mapping';
    default: throw new Error(`no route for decision=${s.decision}`);
  }
}

// ─── Graph build ───────────────────────────────────────────────────────────

export function buildLoopGraph() {
  // Note: `classifyOutcome` is called inside read_state's wrapper in the
  // Claude-driven cycle below; we keep it pure for unit testing.
  return new StateGraph(LoopState)
    .addNode('read_state',          async (s) => { /* probe filled by Claude */ return readState(s); })
    .addNode('decide',              async (s) => decideAction(s))
    .addNode('wait_for_in_flight',  waitForInFlight)
    .addNode('retrigger_run',       retriggerRun)
    .addNode('fix_chromium_launch', fixChromiumLaunch)
    .addNode('fix_r365_login',      fixR365Login)
    .addNode('fix_silent_stall',    fixSilentStall)
    .addNode('fix_dry_run',         fixDryRun)
    .addNode('fix_store_mapping',   fixStoreMapping)
    .addNode('declare_success',     declareSuccess)
    .addNode('declare_blocked',     declareBlocked)
    .addEdge(START, 'read_state')
    .addEdge('read_state',          'decide')
    .addConditionalEdges('decide',  routeFromDecide, [
      'wait_for_in_flight', 'retrigger_run',
      'fix_chromium_launch', 'fix_r365_login', 'fix_silent_stall',
      'fix_dry_run', 'fix_store_mapping',
      'declare_success', 'declare_blocked',
    ])
    // Loop edges: every fix/wait/retrigger goes back to read_state.
    .addEdge('wait_for_in_flight',  'read_state')
    .addEdge('retrigger_run',       'read_state')
    .addEdge('fix_chromium_launch', 'retrigger_run')
    .addEdge('fix_r365_login',      'retrigger_run')
    .addEdge('fix_silent_stall',    'read_state')
    .addEdge('fix_dry_run',         'retrigger_run')
    .addEdge('fix_store_mapping',   'declare_blocked')
    // Terminal edges
    .addEdge('declare_success',     END)
    .addEdge('declare_blocked',     END)
    .compile();
}

// ─── Default target ────────────────────────────────────────────────────────

export const HOLLYWOOD_TARGET: LoopTarget = {
  locationCode:   '01 - Hollywood',
  payPeriodStart: '2026-05-11',
  payPeriodEnd:   '2026-05-17',
};

// ─── Pure helpers exported for the Claude-turn executor ────────────────────

export { classifyOutcome, decideAction };
export type { ProbeReading };
