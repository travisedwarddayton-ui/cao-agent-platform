// R365 login LangGraph — engineered to match the bakery DSS commit graph's
// conventions (Travis directive 2026-05-17). The Uber driver invokes
// `runR365LoginGraph(...)` instead of calling `r365Login(page)` or
// `runVisionLogin(...)` inline.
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
// Topology (vision-default per Travis 2026-05-17):
//
//   START
//     ↓
//   record_login_pending   — pre-action Mongo audit write
//     ↓
//   nav_to_login           — page.goto(R365_URL, commit) + window.stop on err
//     ↓
//   detect_login_ui        — classify what R365 served (already_in | other)
//     ↓ (conditional)
//     ├─ already_in        → verify_logged_in
//     └─ everything else   → vision_login → verify_logged_in
//                                              ↓ (conditional)
//                                              ├─ outcome=logged_in    → complete_login_audit → END
//                                              ├─ failed + attempt < 2 → recover_refresh → vision_login (cycle)
//                                              └─ failed + attempt = 2 → complete_login_audit → END (outcome=failed)
//
// Recovery: refresh + retry exactly once, then refuse.
// Audit collection: r365_login_audit (separate from uber/dss audits).

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import type { Page } from 'playwright';

import type { ScreenshotSink, VisionStep } from './vision-approve-agent.js';
import { runVisionLogin } from './uber-vision-agents.js';
import {
  recordLoginPending,
  completeLoginAudit,
} from './uber-r365-login-audit-store.js';

// ─── Public types ───────────────────────────────────────────────────────────

export type LoginOutcome = 'logged_in' | 'failed';

export type LoginFailReason =
  | 'login_audit_pending_failed'
  | 'login_nav_failed'
  | 'login_ui_unrecognized'
  | 'login_vision_failed'
  | 'login_verify_failed'
  | 'login_recovery_failed'
  | 'login_recovery_exhausted';

export type DetectedLoginUi = 'already_in' | 'oidc' | 'legacy' | 'unrecognized';

export interface LoginGraphInput {
  page:         Page;
  sink:         ScreenshotSink;
  loginUrl:     string;
  username:     string;
  password:     string;
  runId:        string;
  locationCode: string;
}

export interface LoginGraphResult {
  outcome:      LoginOutcome;
  reasonCode:   LoginFailReason | 'logged_in';
  reason:       string;
  finalUrl:     string;
  attempts:     number;
  detectedUi:   DetectedLoginUi | null;
  visionSteps:  VisionStep[];
  auditEventId: string | null;
}

// ─── State ──────────────────────────────────────────────────────────────────

const LoginState = Annotation.Root({
  // Inputs — immutable for the run
  loginUrl:     Annotation<string>(),
  username:     Annotation<string>(),
  password:     Annotation<string>(),
  runId:        Annotation<string>(),
  locationCode: Annotation<string>(),

  // Shared resources
  page: Annotation<Page>(),
  sink: Annotation<ScreenshotSink>(),

  // Computed during the run
  loginAuditId:    Annotation<string | null>(),
  attempts:        Annotation<number>(),
  detectedUi:      Annotation<DetectedLoginUi | null>(),
  visionRun:       Annotation<{ status: string; reason?: string; steps: VisionStep[] } | null>(),
  pageStateAtFail: Annotation<any>(),
  finalUrl:        Annotation<string>(),

  // Audit trail of every attempt. recover_refresh wipes outcome/reason on
  // the way back to vision_login so the cycle isn't short-circuited; this
  // accumulator preserves the per-attempt failure reasons so they survive
  // into the final audit doc and aren't lost when only the last attempt's
  // reason is visible. Source of truth for "why did attempt 1 fail?" in
  // post-mortem reads.
  priorAttempts: Annotation<Array<{ attempt: number; reasonCode: LoginFailReason | 'logged_in'; reason: string }>>({
    reducer: (curr, next) => [...(curr ?? []), ...(next ?? [])],
    default: () => [],
  }),

  // Outcome (set ONLY by terminal/decision nodes — strict contract)
  outcome:    Annotation<LoginOutcome | null>(),
  reasonCode: Annotation<LoginFailReason | 'logged_in' | null>(),
  reason:     Annotation<string | null>(),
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

async function navToLogin(s: State): Promise<Partial<State>> {
  logStep('nav_to_login', `page.goto(${s.loginUrl})`);
  try {
    // 'commit' returns on response headers — R365's SPA bundle never fires
    // 'load' reliably from Cloud Run egress. Same pattern as the production
    // bakery scraper at src/r365/scraper.ts:159.
    await s.page.goto(s.loginUrl, { waitUntil: 'commit', timeout: 120_000 });

    // Settle: give R365's SPA + the OIDC redirect chain (root →
    // /#/user/login → identity.restaurant365.com/Account/Login) time to
    // finish rendering before vision_login takes its first screenshot.
    // Without this, the screenshot is a ~7KB white frame and Anthropic
    // can't decide what to do, then times out.
    //
    // Aligned with the bakery flow's patience profile — dss-workflow.ts
    // r365Login waits up to 240s for the password input to be visible.
    // We're vision-only so we can't wait on a selector, but networkidle
    // (500ms quiet window) is the page-level equivalent. 60s ceiling
    // matches the lower bound of bakery's selector wait. Catch so a
    // never-idle SPA doesn't block — vision can still drive whatever's
    // rendered.
    await s.page.waitForLoadState('networkidle', { timeout: 60_000 }).catch(() => {});

    logStep('nav_to_login', `landed url=${s.page.url().slice(0, 120)}`);
    return {};
  } catch (err: any) {
    // Soft-fail: page.goto may time out but the page might still have
    // rendered enough for detect_login_ui + vision_login to work. Call
    // window.stop() to halt in-flight fetches so subsequent screenshots
    // can succeed against whatever DOM is in place. Only return outcome=
    // 'failed' if even window.stop() throws.
    logStep('nav_to_login', `goto threw (continuing): ${err?.message ?? err}`);
    try {
      await s.page.evaluate(() => { try { window.stop(); } catch {} });
      return {};
    } catch (stopErr: any) {
      return {
        outcome:    'failed',
        reasonCode: 'login_nav_failed',
        reason:     `navigation failed and window.stop() threw: ${stopErr?.message ?? stopErr}`,
      };
    }
  }
}

async function detectLoginUi(s: State): Promise<Partial<State>> {
  const url = s.page.url();
  logStep('detect_login_ui', `url=${url.slice(0, 120)}`);

  // Fast-path: already on /react/* means we're logged in (cached session).
  if (/\/react\//.test(url)) {
    return { detectedUi: 'already_in' };
  }

  // Classify by URL host/path. The form selectors aren't needed here —
  // vision_login adapts to whatever it sees. detectedUi is informational
  // for the audit and routing.
  if (/identity\.restaurant365\.com/.test(url)) {
    return { detectedUi: 'oidc' };
  }
  if (/#\/user\/login/.test(url) || /\/Account\/Login/.test(url)) {
    return { detectedUi: 'legacy' };
  }

  // Default: vision agent handles it.
  return { detectedUi: 'unrecognized' };
}

async function visionLoginNode(s: State): Promise<Partial<State>> {
  logStep('vision_login', `attempt=${s.attempts} detectedUi=${s.detectedUi}`);
  try {
    const out = await runVisionLogin({
      page:     s.page,
      loginUrl: s.loginUrl,
      username: s.username,
      password: s.password,
      sink:     s.sink,
      runId:    `${s.runId}-attempt${s.attempts}`,
      maxSteps: 20,
    });
    if (out.status !== 'logged_in') {
      const reason = `vision_login attempt ${s.attempts}: ${out.reason ?? 'unknown'} (steps=${out.steps.length})`;
      // Emit the failure reason to stdout immediately so it survives
      // recover_refresh's state wipe. Without this log, attempt-1 reasons
      // were invisible in Cloud Run logs — only the final attempt's
      // reason made it into the audit doc.
      logStep('vision_login', `FAILED ${reason}`);
      return {
        visionRun:  { status: out.status, reason: out.reason, steps: out.steps },
        outcome:    'failed',
        reasonCode: 'login_vision_failed',
        reason,
      };
    }
    return { visionRun: { status: out.status, steps: out.steps } };
  } catch (err: any) {
    const reason = `vision_login threw on attempt ${s.attempts}: ${err?.message ?? err}`;
    logStep('vision_login', `THREW ${reason}`);
    return {
      visionRun:  { status: 'failed', reason: String(err?.message ?? err), steps: [] },
      outcome:    'failed',
      reasonCode: 'login_vision_failed',
      reason,
    };
  }
}

async function verifyLoggedIn(s: State): Promise<Partial<State>> {
  const url = s.page.url();
  logStep('verify_logged_in', `url=${url.slice(0, 120)} attempts=${s.attempts}`);

  // Success: URL on /react/* OR includes oidc_completed=true (auth completed
  // even if the final hash→react hop is still in flight).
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
  // outcome/reason/reasonCode for the retry cycle. Otherwise the attempt-1
  // failure reason is permanently lost.
  const priorAttempt = (s.reasonCode && s.reason)
    ? [{ attempt: s.attempts, reasonCode: s.reasonCode, reason: s.reason }]
    : [];
  try {
    await s.page.reload({ waitUntil: 'commit', timeout: 120_000 });
    // Same settle profile as nav_to_login — give the redirect chain time
    // to land before the retry attempt screenshots.
    await s.page.waitForLoadState('networkidle', { timeout: 60_000 }).catch(() => {});
    // Halt any still-pending navigations so the next screenshot doesn't
    // hit Playwright's "page is still navigating" guard. The 23:16:52
    // Hollywood failure was page.screenshot timing out at 30s on a page
    // mid-OIDC-redirect; window.stop() prevents that recurrence.
    await s.page.evaluate(() => { try { window.stop(); } catch {} }).catch(() => {});
    // Clear the outcome so the cycle back through vision_login isn't
    // short-circuited by the previous failure. Increment attempts.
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
  // Emit each prior attempt's reason to stdout so the full attempt history
  // is recoverable from Cloud Run logs without reading the Mongo audit.
  for (const p of s.priorAttempts ?? []) {
    logStep('complete_login_audit', `priorAttempt[${p.attempt}] reasonCode=${p.reasonCode} reason="${p.reason.slice(0, 200)}"`);
  }
  if (s.loginAuditId) {
    try {
      await completeLoginAudit({
        auditEventId:    s.loginAuditId,
        status:          s.outcome === 'logged_in' ? 'success' : 'failed',
        attempts:        s.attempts,
        detectedUi:      s.detectedUi ?? null,
        finalUrl:        s.finalUrl ?? s.page.url(),
        reasonCode:      s.reasonCode ?? null,
        reason:          s.reason ?? null,
        visionSteps:     s.visionRun?.steps?.length ?? 0,
        pageStateAtFail: s.pageStateAtFail ?? null,
        priorAttempts:   s.priorAttempts ?? [],
      });
    } catch (err: any) {
      // Audit persistence failure must not mask the actual login outcome.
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

const afterDetect = (s: State): string => {
  if (s.outcome === 'failed') return 'complete_login_audit';
  if (s.detectedUi === 'already_in') return 'verify_logged_in';
  return 'vision_login';
};

// vision_login failure is a transient class (Anthropic timeout, network blip).
// Treat it the same as verify_logged_in failure — refresh + retry once, then
// give up. Without this branch, attempt 1 of vision_login lands directly in
// complete_login_audit and the "retry once" Travis asked for never happens.
const afterVision = (s: State): string => {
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
  return 'vision_login';
};

// ─── Graph build ────────────────────────────────────────────────────────────

let _compiled: ReturnType<ReturnType<typeof buildGraph>['compile']> | null = null;

/** Exported so scripts can compile + render the graph for visual inspection.
 *  Mirrors the bakery commit graph's `buildGraph()` export. */
export function buildGraph() {
  return new StateGraph(LoginState)
    .addNode('record_login_pending', recordLoginAuditPendingNode)
    .addNode('nav_to_login',         navToLogin)
    .addNode('detect_login_ui',      detectLoginUi)
    .addNode('vision_login',         visionLoginNode)
    .addNode('verify_logged_in',     verifyLoggedIn)
    .addNode('recover_refresh',      recoverRefresh)
    .addNode('complete_login_audit', completeLoginAuditNode)

    .addEdge(START, 'record_login_pending')
    .addConditionalEdges('record_login_pending', continueOrAbort('nav_to_login'),    ['nav_to_login', 'complete_login_audit'])
    .addConditionalEdges('nav_to_login',         continueOrAbort('detect_login_ui'), ['detect_login_ui', 'complete_login_audit'])
    .addConditionalEdges('detect_login_ui',      afterDetect,                        ['verify_logged_in', 'vision_login', 'complete_login_audit'])
    .addConditionalEdges('vision_login',         afterVision,                        ['verify_logged_in', 'recover_refresh', 'complete_login_audit'])
    .addConditionalEdges('verify_logged_in',     afterVerify,                        ['complete_login_audit', 'recover_refresh'])
    .addConditionalEdges('recover_refresh',      afterRecover,                       ['vision_login', 'complete_login_audit'])
    .addEdge('complete_login_audit', END);
}

// ─── Public entry ───────────────────────────────────────────────────────────

export async function runR365LoginGraph(input: LoginGraphInput): Promise<LoginGraphResult> {
  if (!_compiled) _compiled = buildGraph().compile();

  const initial: State = {
    loginUrl:        input.loginUrl,
    username:        input.username,
    password:        input.password,
    runId:           input.runId,
    locationCode:    input.locationCode,
    page:            input.page,
    sink:            input.sink,
    loginAuditId:    null,
    attempts:        1,
    detectedUi:      null,
    visionRun:       null,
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
    detectedUi:   final.detectedUi ?? null,
    visionSteps:  final.visionRun?.steps ?? [],
    auditEventId: final.loginAuditId ?? null,
  };
}
