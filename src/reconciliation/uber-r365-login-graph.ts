// R365 login LangGraph — engineered to match the bakery DSS commit graph's
// conventions (Travis directive 2026-05-17). The Uber driver invokes
// `runR365LoginGraph(...)` instead of calling `r365Login(page)` inline,
// so the audit + retry + state-machine surface is uniform with the rest
// of the reconciliation graph.
//
// **Login itself uses the bakery's exact selector-based `r365Login(page)`
// from `src/reconciliation/dss-workflow.ts`.** Travis directive 2026-05-17:
// "replicate exactly the bakery login. When you're logged in, you have to
// use the vision api." Vision is for the POST-LOGIN R365 surfaces that
// churn (DSS approve, BD form). Login is a stable surface — selectors
// have worked for months. Mirror, don't reinvent.
//
// Architectural mirror of `dss-commit-graph.ts`:
//   - State as Annotation.Root with inputs / shared / computed / outcome sections
//   - Every node: async (s) => Promise<Partial<State>>
//   - Strict failure contract: failure ALWAYS populates outcome='failed' +
//     reasonCode + reason; nothing else may set the outcome
//   - Pre-action audit (record_login_pending) writes to Mongo BEFORE any
//     browser action
//   - Terminal `complete_login_audit` every path passes through
//   - Conditional edges via dedicated router functions, never inline branches
//   - buildGraph() exported (for scripts/visualisation) + cached singleton
//
// Topology:
//
//   START
//     ↓
//   record_login_pending   — pre-action Mongo audit write
//     ↓
//   r365_login             — bakery's r365Login(page); throws on failure
//     ↓
//   verify_logged_in       — URL on /react/* or oidc_completed=true
//     ↓ (conditional)
//     ├─ outcome=logged_in    → complete_login_audit → END
//     ├─ failed + attempt < 2 → recover_refresh → r365_login (cycle)
//     └─ failed + attempt = 2 → complete_login_audit → END (outcome=failed)
//
// Recovery: refresh + retry exactly once, then refuse.
// Audit collection: r365_login_audit (separate from uber/dss audits).

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import type { Page } from 'playwright';

import { r365Login } from './dss-workflow.js';
import {
  recordLoginPending,
  completeLoginAudit,
} from './uber-r365-login-audit-store.js';

// ─── Public types ───────────────────────────────────────────────────────────

export type LoginOutcome = 'logged_in' | 'failed';

export type LoginFailReason =
  | 'login_audit_pending_failed'
  | 'login_bakery_failed'
  | 'login_verify_failed'
  | 'login_recovery_failed'
  | 'login_recovery_exhausted';

export interface LoginGraphInput {
  page:         Page;
  runId:        string;
  locationCode: string;
}

export interface LoginGraphResult {
  outcome:      LoginOutcome;
  reasonCode:   LoginFailReason | 'logged_in';
  reason:       string;
  finalUrl:     string;
  attempts:     number;
  auditEventId: string | null;
}

// ─── State ──────────────────────────────────────────────────────────────────

const LoginState = Annotation.Root({
  // Inputs — immutable for the run
  runId:        Annotation<string>(),
  locationCode: Annotation<string>(),

  // Shared resources
  page: Annotation<Page>(),

  // Computed during the run
  loginAuditId:    Annotation<string | null>(),
  attempts:        Annotation<number>(),
  pageStateAtFail: Annotation<any>(),
  finalUrl:        Annotation<string>(),

  // Outcome (set ONLY by terminal/decision nodes — strict contract)
  outcome:    Annotation<LoginOutcome | null>(),
  reasonCode: Annotation<LoginFailReason | 'logged_in' | null>(),
  reason:     Annotation<string | null>(),

  // Audit trail of every attempt. recover_refresh wipes outcome/reason on
  // the way back to r365_login so the cycle isn't short-circuited; this
  // accumulator preserves the per-attempt failure reasons so they survive
  // into the final audit doc and aren't lost when only the last attempt's
  // reason is visible.
  priorAttempts: Annotation<Array<{ attempt: number; reasonCode: LoginFailReason | 'logged_in'; reason: string }>>({
    reducer: (curr, next) => [...(curr ?? []), ...(next ?? [])],
    default: () => [],
  }),
});

type State = typeof LoginState.State;

// ─── Helpers ────────────────────────────────────────────────────────────────

function logStep(node: string, message: string): void {
  console.log(`[r365-login-graph] ${node}: ${message}`);
}

// ─── Nodes ──────────────────────────────────────────────────────────────────
//
// Each node is async, takes the state, returns a partial state. Failure
// always populates `outcome='failed'` + `reasonCode` + `reason`; the
// router then short-circuits to complete_login_audit. Nothing else may
// set the outcome — same contract as the bakery commit graph.

async function recordLoginAuditPendingNode(s: State): Promise<Partial<State>> {
  logStep('record_login_pending', `runId=${s.runId} location=${s.locationCode}`);
  try {
    const id = await recordLoginPending({
      runId:        s.runId,
      locationCode: s.locationCode,
    });
    return { loginAuditId: id };
  } catch (err: any) {
    return {
      outcome:    'failed',
      reasonCode: 'login_audit_pending_failed',
      reason:     `failed to record login_audit_pending: ${err?.message ?? err}`,
    };
  }
}

async function r365LoginNode(s: State): Promise<Partial<State>> {
  logStep('r365_login', `attempt=${s.attempts} (bakery selector-based)`);
  try {
    // Direct call to the production bakery login. This is the exact same
    // function the DSS approve flow uses successfully every day. No vision,
    // no re-implementation — the bakery's proven 240s waitForSelector +
    // 240s waitForURL patience profile owns this path.
    await r365Login(s.page);
    logStep('r365_login', `r365Login() returned; url=${s.page.url().slice(0, 120)}`);
    return {};
  } catch (err: any) {
    const reason = `r365_login attempt ${s.attempts}: ${err?.message ?? err}`;
    logStep('r365_login', `FAILED ${reason}`);
    return {
      outcome:    'failed',
      reasonCode: 'login_bakery_failed',
      reason,
    };
  }
}

async function verifyLoggedIn(s: State): Promise<Partial<State>> {
  const url = s.page.url();
  logStep('verify_logged_in', `url=${url.slice(0, 120)} attempts=${s.attempts}`);

  // Success: URL on /react/* OR includes oidc_completed=true (auth completed
  // even if the final hash→react hop is still in flight). Same predicate as
  // bakery r365Login's terminal waitForURL.
  if (/\/react\//.test(url) || /oidc_completed=true/.test(url)) {
    return {
      outcome:    'logged_in',
      reasonCode: 'logged_in',
      reason:     `verified at ${url.slice(0, 200)}`,
      finalUrl:   url,
    };
  }

  // Failure: capture page state for the audit so the next debug round has
  // concrete data, not guesses.
  const title = await s.page.title().catch(() => '?');
  const inputs = await s.page.evaluate(() => {
    return Array.from(document.querySelectorAll('input')).slice(0, 8).map((el, i) => ({
      i,
      type: el.getAttribute('type'),
      name: el.getAttribute('name'),
      id:   el.getAttribute('id'),
      visible: !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length),
    }));
  }).catch(() => []);

  return {
    finalUrl:         url,
    pageStateAtFail:  { url, title, inputs },
    outcome:          'failed',
    reasonCode:       'login_verify_failed',
    reason:           `verify_logged_in: URL did not match /react/ or oidc_completed=true (url=${url.slice(0, 200)})`,
  };
}

async function recoverRefresh(s: State): Promise<Partial<State>> {
  logStep('recover_refresh', `attempts so far=${s.attempts} priorReason="${(s.reason ?? '').slice(0, 200)}"`);
  // Snapshot the prior attempt's failure into priorAttempts BEFORE we wipe
  // outcome/reason/reasonCode for the retry cycle.
  const priorAttempt = (s.reasonCode && s.reason)
    ? [{ attempt: s.attempts, reasonCode: s.reasonCode, reason: s.reason }]
    : [];
  try {
    await s.page.reload({ waitUntil: 'commit', timeout: 120_000 });
    return {
      priorAttempts: priorAttempt,
      outcome:       null,
      reasonCode:    null,
      reason:        null,
      attempts:      s.attempts + 1,
    };
  } catch (err: any) {
    return {
      priorAttempts: priorAttempt,
      outcome:       'failed',
      reasonCode:    'login_recovery_failed',
      reason:        `recover_refresh threw: ${err?.message ?? err}`,
    };
  }
}

async function completeLoginAuditNode(s: State): Promise<Partial<State>> {
  logStep('complete_login_audit', `outcome=${s.outcome ?? 'failed'} reasonCode=${s.reasonCode ?? '(none)'} attempts=${s.attempts} priorAttempts=${(s.priorAttempts ?? []).length}`);
  for (const p of s.priorAttempts ?? []) {
    logStep('complete_login_audit', `priorAttempt[${p.attempt}] reasonCode=${p.reasonCode} reason="${p.reason.slice(0, 200)}"`);
  }
  if (s.loginAuditId) {
    try {
      await completeLoginAudit({
        auditEventId:    s.loginAuditId,
        status:          s.outcome === 'logged_in' ? 'success' : 'failed',
        attempts:        s.attempts,
        detectedUi:      null,
        finalUrl:        s.finalUrl ?? s.page.url(),
        reasonCode:      s.reasonCode ?? null,
        reason:          s.reason ?? null,
        visionSteps:     0,
        pageStateAtFail: s.pageStateAtFail ?? null,
        priorAttempts:   s.priorAttempts ?? [],
      });
    } catch (err: any) {
      console.warn(`[r365-login-graph] complete_login_audit: persist failed (non-fatal): ${err?.message ?? err}`);
    }
  }
  // complete_login_audit NEVER modifies outcome — only persists.
  return {};
}

// ─── Routing ────────────────────────────────────────────────────────────────

function continueOrAbort(next: string) {
  return (s: State): string =>
    (s.outcome === 'failed') ? 'complete_login_audit' : next;
}

// r365_login failure (e.g. waitForSelector timeout) is the dominant
// failure class today — R365 intermittently refuses to render the form
// within 240s from Cloud Run egress. Route failure into recover_refresh
// so attempts<2 actually gets the retry, same as verify_logged_in does.
const afterLogin = (s: State): string => {
  if (s.outcome === 'failed') {
    return s.attempts < 2 ? 'recover_refresh' : 'complete_login_audit';
  }
  return 'verify_logged_in';
};

const afterVerify = (s: State): string => {
  if (s.outcome === 'logged_in') return 'complete_login_audit';
  if (s.attempts < 2) return 'recover_refresh';
  return 'complete_login_audit';
};

const afterRecover = (s: State): string => {
  if (s.outcome === 'failed') return 'complete_login_audit';
  return 'r365_login';
};

// ─── Graph build ────────────────────────────────────────────────────────────

let _compiled: ReturnType<ReturnType<typeof buildGraph>['compile']> | null = null;

/** Exported so scripts can compile + render the graph for visual inspection.
 *  Mirrors the bakery commit graph's `buildGraph()` export. */
export function buildGraph() {
  return new StateGraph(LoginState)
    .addNode('record_login_pending', recordLoginAuditPendingNode)
    .addNode('r365_login',           r365LoginNode)
    .addNode('verify_logged_in',     verifyLoggedIn)
    .addNode('recover_refresh',      recoverRefresh)
    .addNode('complete_login_audit', completeLoginAuditNode)

    .addEdge(START, 'record_login_pending')
    .addConditionalEdges('record_login_pending', continueOrAbort('r365_login'),       ['r365_login',       'complete_login_audit'])
    .addConditionalEdges('r365_login',           afterLogin,                          ['verify_logged_in', 'recover_refresh', 'complete_login_audit'])
    .addConditionalEdges('verify_logged_in',     afterVerify,                         ['complete_login_audit', 'recover_refresh'])
    .addConditionalEdges('recover_refresh',      afterRecover,                        ['r365_login', 'complete_login_audit'])
    .addEdge('complete_login_audit', END);
}

// ─── Public entry ───────────────────────────────────────────────────────────

export async function runR365LoginGraph(input: LoginGraphInput): Promise<LoginGraphResult> {
  if (!_compiled) _compiled = buildGraph().compile();

  const initial: State = {
    runId:           input.runId,
    locationCode:    input.locationCode,
    page:            input.page,
    loginAuditId:    null,
    attempts:        1,
    pageStateAtFail: null,
    finalUrl:        '',
    outcome:         null,
    reasonCode:      null,
    reason:          null,
    priorAttempts:   [],
  };

  const final = await _compiled.invoke(initial);

  const outcome: LoginOutcome = final.outcome === 'logged_in' ? 'logged_in' : 'failed';
  return {
    outcome,
    reasonCode:   (final.reasonCode ?? (outcome === 'logged_in' ? 'logged_in' : 'login_recovery_exhausted')) as LoginFailReason | 'logged_in',
    reason:       final.reason ?? (outcome === 'logged_in' ? 'verified' : 'login flow refused without explicit reason'),
    finalUrl:     final.finalUrl || input.page.url(),
    attempts:     final.attempts ?? 1,
    auditEventId: final.loginAuditId ?? null,
  };
}
