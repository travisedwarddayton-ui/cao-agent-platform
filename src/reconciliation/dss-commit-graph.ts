// LangGraph state machine for the DSS approval *commit* path.
//
// Why this exists
// ───────────────
// The commit branch of approveViaVision used to be one big imperative
// for-each loop with a chain of `if (!writeResult.ok) continue;` guards.
// On 2026-05-09 that style let a regression slip past unnoticed: the
// 04-24 plan (vision agent TYPES the deposit, then clicks Approve) had
// been silently replaced by a 05-08 fix that did a backend PUT instead.
// The PUT only updates form-layer fields and doesn't trigger the Kendo
// dirty-check that creates the journal Deposit 1 line item — so on rows
// where the line didn't pre-exist (Bird Road 2026-05-07), the row got
// approved with $0 deposit and a phantom shortage in the books.
//
// Imperative chains hide preconditions. A graph makes them explicit:
// every transition is a typed edge, every abort is a terminal node with a
// reason code, and there is no way to reach `vision_approve` without
// having gone through `verify_journal_line` first.
//
// Topology
// ────────
//   run_gate → diff_against_preview → record_audit_pending → navigate_to_form
//                                                                 │
//                                                                 ▼
//                                                        type_deposit (vision)
//                                                                 │
//                                                                 ▼
//                                                        vision_approve (vision)
//                                                                 │
//                                                                 ▼
//                                                        verify_grid
//                                                            │         │
//                                       strict-zero pass  ───┘         │ ANY post-state violation
//                                       (status=Approved              ─┴─→ auto_unapprove
//                                        AND totalDeposit≈expected         (typing didn't propagate
//                                        AND overShort==0)                  OR cash drawer non-zero)
//                                                 │                              │
//                                                 ▼                              ▼
//                                          complete_audit (saved)         complete_audit (failed)
//
// Two design rules in plain language:
//
// 1) Why post-condition not pre-condition: an earlier draft tried to
//    verify the journal Deposit 1 line existed BEFORE clicking Approve.
//    Live evidence (Bird Road 2026-05-07, 2026-05-09 first verify run)
//    showed the journal line is NOT created by typing alone — it
//    materialises in R365's Save handler, which fires only on the
//    Approve click. So the honest check is: let Approve happen, then
//    verify the post-state.
//
// 2) Why strict zero on overShort: per memory/feedback_cao_strict_zero_
//    accounting.md, books either close or refuse — no tolerance band.
//    Operational variance (e.g. cash drawer $20 short of expected) is
//    a real signal that the store-level cash handling didn't tie; it
//    must be investigated at the store, not absorbed at the gate. So
//    even if status=Approved and totalDeposit propagated correctly, a
//    non-zero overShort post-approve is still a strict-zero violation,
//    and the row gets walked back via auto_unapprove.

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import type { Page } from 'playwright';

import { isApprovable, diffAccounting, type AccountingDiagnostics, type GateResult, type GateReasonCode } from './approval-gates.js';
import {
  fetchDSSStatusMap,
  dismissBlockingModals,
  probeUnapprove,
  captureJournalLines,
} from './dss-workflow.js';
import {
  checkInvariants,
  formatViolations,
  type BalancedState,
} from './dss-commit-invariants.js';
import {
  runVisionTypeDeposit,
  runVisionApprove,
  type VisionTypeResult,
  type VisionApproveResult,
  type ScreenshotSink,
} from './vision-approve-agent.js';
import {
  recordApprovalAttempt,
  completeApprovalAttempt,
  type DSSApprovalSource,
} from './audit_store.js';
import { r365Col } from '../bakery/r365_store.js';

// ─── Public types ───────────────────────────────────────────────────────────

export type CommitOutcome = 'saved' | 'failed';

export interface CommitGraphInput {
  date:               string;
  location:           string;
  formUrl:            string;
  user:               { userId: string; name: string; email: string };
  page:               Page;
  sink:               ScreenshotSink;
  /** Snapshot from the preview bundle. Commit refuses on any field drift.
   *  Pass `null` for the single-click approve flow (no separate preview);
   *  the graph will skip drift detection in that case. */
  previewedAccounting: AccountingDiagnostics | null;
  /** UI path that triggered the commit. Recorded in the audit log. */
  source:             DSSApprovalSource;
  bulkBatchId?:       string | null;
  bulkBatchSize?:     number;
}

export interface CommitGraphResult {
  outcome:            CommitOutcome;
  /** Concrete reason code matching the audit log + GateReasonCode taxonomy. */
  reasonCode:         CommitFailReason | 'saved';
  reason:             string;
  /** Final R365 grid state (commit success only). */
  finalApprovalStatus?: string;
  /** Audit event id for downstream cross-referencing. */
  auditEventId?:      string;
  /** Vision-agent runs (one per agent invocation). Empty on early aborts. */
  typeRun?:           VisionTypeResult;
  approveRun?:        VisionApproveResult;
  /** Final accounting snapshot from the freshly-run gate. */
  finalAccounting?:   AccountingDiagnostics;
  /** Post-approve grid totals (status, totalDeposit, overShort). */
  postGridState?:     { approvalStatus: string; totalDeposit: number | null; overShort: number | null };
  /** Set when auto_unapprove ran (phantom-shortage recovery). */
  unapproveResult?:   any;
}

export type CommitFailReason =
  | GateReasonCode
  | 'snapshot_drift'
  | 'audit_pending_failed'
  | 'navigation_failed'
  | 'type_deposit_failed'
  | 'vision_approve_failed'
  | 'grid_verify_mismatch'
  | 'phantom_shortage_unapproved'
  | 'phantom_shortage_unapprove_failed'
  | 'audit_persist_failed'
  /** Travis 2026-05-13: balance OR consistency invariants violated
   *  post-approve. The change broke double-entry OR the typed amount
   *  didn't materialise in the journal. Routed to auto_unapprove. */
  | 'invariant_violation'
  | 'snapshot_failed'
  /** Precondition check at snapshot_pre: R365 grid shows this row as
   *  already Approved before we typed anything. Causes:
   *    (a) double-click race in the dashboard
   *    (b) another operator approved the same row in a parallel session
   *    (c) the bakery poller scraped a stale "In Progress" status that
   *        had already flipped on R365's side
   *  All three resolve the same way: refuse the commit without mutation.
   *  No auto_unapprove (we didn't change anything). */
  | 'already_approved';

// ─── State ──────────────────────────────────────────────────────────────────
//
// LangGraph state has two layers: the immutable *inputs* and the
// progressively-populated *computed* fields. We flatten both into a single
// Annotation root because the graph runs in a single process — there's no
// serialization boundary that would force us to split.
//
// `page` and `sink` are non-serializable resources; LangGraph's TS runtime
// tolerates that as long as we don't try to persist/replay state.

const CommitState = Annotation.Root({
  // Inputs — immutable for the run.
  date:                Annotation<string>(),
  location:            Annotation<string>(),
  formUrl:             Annotation<string>(),
  user:                Annotation<CommitGraphInput['user']>(),
  previewedAccounting: Annotation<AccountingDiagnostics | null>(),
  source:              Annotation<DSSApprovalSource>(),
  bulkBatchId:         Annotation<string | null>(),
  bulkBatchSize:       Annotation<number>(),

  // Shared resources.
  page: Annotation<Page>(),
  sink: Annotation<ScreenshotSink>(),

  // Computed during the run.
  gateResult:          Annotation<GateResult | null>(),
  expectedDeposit:     Annotation<number | null>(),
  auditEventId:        Annotation<string | null>(),
  typeRun:             Annotation<VisionTypeResult | null>(),
  approveRun:          Annotation<VisionApproveResult | null>(),
  finalApprovalStatus: Annotation<string | null>(),
  postGridState:       Annotation<{ approvalStatus: string; totalDeposit: number | null; overShort: number | null } | null>(),
  unapproveResult:     Annotation<any>(),

  // Quality-gate snapshots (Travis 2026-05-13).
  // Captured by snapshot_pre / snapshot_post nodes; consumed by
  // assert_invariants. Pre is captured AFTER navigation but BEFORE
  // type_deposit; post is captured AFTER vision_approve + grid settle.
  snapshotPre:         Annotation<BalancedState | null>(),
  snapshotPost:        Annotation<BalancedState | null>(),
  /** True after verify_grid passes its grid-only checks; gates the
   *  snapshot_post → assert_invariants path. */
  strictZeroPassed:    Annotation<boolean>(),

  // Outcome (read by the END router).
  outcome:    Annotation<CommitOutcome | null>(),
  reasonCode: Annotation<CommitFailReason | 'saved' | null>(),
  reason:     Annotation<string | null>(),
});

type State = typeof CommitState.State;

// ─── Nodes ─────────────────────────────────────────────────────────────────
//
// Each node is async, takes the state, returns a partial state. Failure
// always populates `outcome='failed'` + `reasonCode` + `reason`; the
// router then short-circuits to the audit-completion terminal node.
// Nothing else may set the outcome — that's the contract that keeps the
// graph honest.

async function runGate(s: State): Promise<Partial<State>> {
  const result = await isApprovable({ page: s.page, date: s.date, location: s.location });
  if (!result.ok) {
    return {
      gateResult: result,
      outcome:    'failed',
      reasonCode: result.reasonCode,
      reason:     `gate failed (${result.reasonCode}): ${result.reason ?? '(no detail)'}`,
    };
  }
  return { gateResult: result };
}

async function diffAgainstPreview(s: State): Promise<Partial<State>> {
  if (!s.gateResult) {
    return {
      outcome:    'failed',
      reasonCode: 'broken_form',
      reason:     'internal: diffAgainstPreview ran without a gateResult',
    };
  }
  // Single-click approve flow (no separate /preview call) passes
  // previewedAccounting=null. Skip drift detection — there's nothing to
  // drift from. The runGate node above already produced a fresh
  // AccountingDiagnostics; that's our source of truth.
  if (s.previewedAccounting != null) {
    const drift = diffAccounting(s.previewedAccounting, s.gateResult.diagnostics);
    if (drift.length > 0) {
      const lines = drift.map(d => `  ${String(d.field)}: preview=${JSON.stringify(d.preview)} commit=${JSON.stringify(d.commit)}`).join('\n');
      return {
        outcome:    'failed',
        reasonCode: 'snapshot_drift',
        reason:     `commit refused: ${drift.length} field(s) drifted between preview and commit — re-preview\n${lines}`,
      };
    }
  }
  return {
    expectedDeposit: s.gateResult.diagnostics.fullDayDeposit ?? 0,
  };
}

async function recordAuditPending(s: State): Promise<Partial<State>> {
  try {
    const id = await recordApprovalAttempt({
      date:            s.date,
      location:        s.location,
      approvedBy:      s.user.userId,
      approvedByName:  s.user.name,
      approvedByEmail: s.user.email,
      source:          s.source,
      bulkBatchId:     s.bulkBatchId ?? null,
      bulkBatchSize:   s.bulkBatchSize ?? 1,
      depositAmount:   s.expectedDeposit ?? null,
    });
    return { auditEventId: id };
  } catch (err: any) {
    return {
      outcome:    'failed',
      reasonCode: 'audit_pending_failed',
      reason:     `failed to record audit event: ${err?.message ?? err}`,
    };
  }
}

async function navigateToForm(s: State): Promise<Partial<State>> {
  try {
    await s.page.goto(s.formUrl, { waitUntil: 'commit', timeout: 60_000 });
    await s.page.waitForTimeout(2_500);
    const frame = s.page.frames().find(f => /DailySalesSummary/i.test(f.url()));
    if (!frame) {
      return {
        outcome:    'failed',
        reasonCode: 'navigation_failed',
        reason:     'iframe did not load within 2.5s',
      };
    }
    const dismissed = await dismissBlockingModals(s.page);
    if (dismissed.length > 0) {
      console.log(`[commit-graph] ${s.location}: dismissed modals via [${dismissed.join(', ')}]`);
      await s.page.waitForTimeout(800);
    }
    return {};
  } catch (err: any) {
    return {
      outcome:    'failed',
      reasonCode: 'navigation_failed',
      reason:     `navigation threw: ${err?.message ?? err}`,
    };
  }
}

async function typeDeposit(s: State): Promise<Partial<State>> {
  const expected = s.expectedDeposit ?? 0;
  const run = await runVisionTypeDeposit({
    page:            s.page,
    context:         { date: s.date, location: s.location },
    sink:            s.sink,
    dryRun:          false,
    expectedDeposit: expected,
  });
  if (run.status === 'failed') {
    return {
      typeRun:    run,
      outcome:    'failed',
      reasonCode: 'type_deposit_failed',
      reason:     `vision type-deposit failed: ${run.reason ?? 'unknown'}`,
    };
  }
  return { typeRun: run };
}

async function visionApprove(s: State): Promise<Partial<State>> {
  const run = await runVisionApprove({
    page:    s.page,
    context: { date: s.date, location: s.location },
    sink:    s.sink,
    dryRun:  false,
  });
  if (run.status === 'failed') {
    return {
      approveRun: run,
      outcome:    'failed',
      reasonCode: 'vision_approve_failed',
      reason:     `vision approve failed: ${run.reason ?? 'unknown'}`,
    };
  }
  return { approveRun: run };
}

async function verifyGrid(s: State): Promise<Partial<State>> {
  // Re-pull the grid until the row's approvalStatus settles. R365 sometimes
  // takes a second or two after the Approve click before the grid view
  // catches up; three attempts spaced 3s apart is the existing convention.
  await s.page.waitForTimeout(2_000);
  let row: { approvalStatus: string; totalDeposit: number | null; overShort: number | null } | null = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const map = await fetchDSSStatusMap(s.page, s.date);
    const r   = map.get(s.location);
    if (r) row = { approvalStatus: r.approvalStatus, totalDeposit: r.totalDeposit ?? null, overShort: r.overShort ?? null };
    if (row && row.approvalStatus.toLowerCase() === 'approved') break;
    if (attempt < 3) await s.page.waitForTimeout(3_000);
  }
  const post = row ?? { approvalStatus: 'unknown', totalDeposit: null, overShort: null };
  const expected = s.expectedDeposit ?? 0;

  // 1. Status must be Approved. If not, the click didn't take.
  if (post.approvalStatus.toLowerCase() !== 'approved') {
    return {
      postGridState:       post,
      finalApprovalStatus: post.approvalStatus,
      outcome:             'failed',
      reasonCode:          'grid_verify_mismatch',
      reason:              `agent claimed ${s.approveRun?.status ?? 'unknown'} but R365 grid shows ${post.approvalStatus} — verification mismatch`,
    };
  }

  // 2. STRICT-ZERO check (the hard rule). The row may only stay Approved
  // when BOTH conditions hold to the cent:
  //   • totalDeposit ≈ what we typed   (typing actually propagated)
  //   • overShort   == 0                (books closed, no operational variance)
  //
  // Either failure is recoverable: auto_unapprove walks the row back
  // and reports the violation as `phantom_shortage_unapproved`. Per
  // memory/feedback_cao_strict_zero_accounting.md the gate refuses on
  // ANY variance — there is no tolerance band. Operational variance
  // (e.g. cash drawer $20 short) gets investigated at the store level,
  // not absorbed at the gate.
  //
  // We use 0.005 as the comparison epsilon (half a cent — same threshold
  // the engine uses for absolute equality), not a tolerance.
  const totalDep  = post.totalDeposit ?? 0;
  const overShort = post.overShort    ?? 0;
  const depositDrift = Math.abs(totalDep  - expected);
  const overShortAbs = Math.abs(overShort - 0);

  if (depositDrift > 0.005 || overShortAbs > 0.005) {
    // Defer outcome — auto_unapprove sets the final reason code based on
    // whether the unapprove succeeds.
    return {
      postGridState:       post,
      finalApprovalStatus: post.approvalStatus,
    };
  }

  // 3. Strict-zero happy path on the GRID. We do NOT set outcome='saved'
  // here anymore (Travis 2026-05-13): the snapshot_post + assert_invariants
  // nodes downstream verify cross-layer (grid ↔ journal) before the
  // commit can be declared safe. verifyGrid only certifies the grid
  // half of the story.
  return {
    postGridState:       post,
    finalApprovalStatus: post.approvalStatus,
    strictZeroPassed:    true,
  };
}

// ─── Quality-gate nodes (Travis 2026-05-13) ─────────────────────────────────

async function snapshotPre(s: State): Promise<Partial<State>> {
  // Capture BEFORE state: grid row + per-line journal totals.
  // Runs after navigate_to_form, before type_deposit. We're already
  // on the form; the helpers re-navigate as needed.
  try {
    const map = await fetchDSSStatusMap(s.page, s.date);
    const row = map.get(s.location);

    // ── Precondition: the row must STILL be Unapproved at this point ────────
    // R365 is the source of truth. If between run_gate (~seconds ago) and now
    // the row flipped to Approved — another operator's parallel session, a
    // dashboard double-click race, or a stale Mongo read that hid an already-
    // approved state — we must refuse BEFORE mutating. Typing into an
    // already-approved row triggers undefined R365 behavior (the form may
    // accept the keystrokes but silently discard them, OR re-fire the journal
    // posting, OR produce a phantom shortage).
    //
    // No auto_unapprove follow-up: nothing was changed, nothing to walk back.
    // The audit row records `already_approved` so the dashboard shows the
    // legitimate refusal reason.
    const grid_approvalStatus = (row?.approvalStatus ?? '').toLowerCase();
    if (grid_approvalStatus === 'approved') {
      return {
        finalApprovalStatus: row?.approvalStatus,
        postGridState:       {
          approvalStatus: row?.approvalStatus ?? 'Approved',
          totalDeposit:   row?.totalDeposit ?? null,
          overShort:      row?.overShort ?? null,
        },
        outcome:    'failed',
        reasonCode: 'already_approved',
        reason:     `R365 already shows this row Approved at snapshot_pre (precondition check). totalDeposit=$${(row?.totalDeposit ?? 0).toFixed(2)} overShort=$${(row?.overShort ?? 0).toFixed(2)}. No mutation performed; safe to refresh dashboard.`,
      };
    }

    const journal = await captureJournalLines(s.page, s.formUrl);
    if (journal.error) {
      // Soft-fail: pre-snapshot is informational. If we can't capture
      // it, assert_invariants will skip B1 + C4 but still run the rest.
      console.warn(`[commit-graph] ${s.location}: snapshot_pre journal capture: ${journal.error}`);
    }
    const snap: BalancedState = {
      capturedAt: new Date().toISOString(),
      grid: {
        approvalStatus: row?.approvalStatus ?? 'unknown',
        totalDeposit:   row?.totalDeposit ?? null,
        overShort:      row?.overShort ?? null,
      },
      journal: {
        totalDebit:  journal.totalDebit,
        totalCredit: journal.totalCredit,
        lines:       journal.lines,
      },
    };
    return { snapshotPre: snap };
  } catch (err: any) {
    return {
      outcome:    'failed',
      reasonCode: 'snapshot_failed',
      reason:     `snapshot_pre failed: ${err?.message ?? err}`,
    };
  }
}

async function snapshotPost(s: State): Promise<Partial<State>> {
  // Capture AFTER state. Runs only when verify_grid passed strict-zero.
  try {
    const map = await fetchDSSStatusMap(s.page, s.date);
    const row = map.get(s.location);
    const journal = await captureJournalLines(s.page, s.formUrl);
    if (journal.error) {
      return {
        outcome:    'failed',
        reasonCode: 'snapshot_failed',
        reason:     `snapshot_post journal capture failed: ${journal.error}`,
      };
    }
    const snap: BalancedState = {
      capturedAt: new Date().toISOString(),
      grid: {
        approvalStatus: row?.approvalStatus ?? 'unknown',
        totalDeposit:   row?.totalDeposit ?? null,
        overShort:      row?.overShort ?? null,
      },
      journal: {
        totalDebit:  journal.totalDebit,
        totalCredit: journal.totalCredit,
        lines:       journal.lines,
      },
    };
    return { snapshotPost: snap };
  } catch (err: any) {
    return {
      outcome:    'failed',
      reasonCode: 'snapshot_failed',
      reason:     `snapshot_post failed: ${err?.message ?? err}`,
    };
  }
}

async function assertInvariants(s: State): Promise<Partial<State>> {
  // Pure invariant check. snapshot_pre + snapshot_post must both be
  // present (snapshot_pre is captured before type_deposit, snapshot_post
  // is captured by the previous node). If either is missing it's an
  // internal error.
  if (!s.snapshotPre || !s.snapshotPost) {
    return {
      outcome:    'failed',
      reasonCode: 'snapshot_failed',
      reason:     `assert_invariants ran without both snapshots (pre=${!!s.snapshotPre}, post=${!!s.snapshotPost})`,
    };
  }
  const expected = s.expectedDeposit ?? 0;
  const result = checkInvariants({
    before:      s.snapshotPre,
    after:       s.snapshotPost,
    typedAmount: expected,
  });

  if (result.ok) {
    // ALL invariants passed. NOW we can declare the commit saved.
    const td = s.snapshotPost.grid.totalDeposit ?? 0;
    return {
      outcome:    'saved',
      reasonCode: 'saved',
      reason:     `committed: grid Approved + totalDeposit=$${td.toFixed(2)} + overShort=$0 + journal balanced + deposit line materialised (agent: ${s.approveRun?.status ?? 'unknown'}, ${s.approveRun?.steps.length ?? 0} steps)`,
    };
  }

  // Violations detected. DO NOT set outcome here — fall through so the
  // router sends us to auto_unapprove with the violation detail.
  console.log(`[commit-graph] ${s.location}: INVARIANT VIOLATIONS:\n${formatViolations(result.violations)}`);
  return {
    reasonCode: 'invariant_violation',
    reason:     `commit failed (invariant_violation):\n${formatViolations(result.violations)}`,
  };
}

// Strict-zero recovery: the row got marked Approved but post-state
// violated the rule — either deposit didn't propagate (typing → form →
// journal pipeline broke) OR operational variance is non-zero
// (cash drawer doesn't tie). Per feedback_cao_strict_zero_accounting.md
// the rule is no tolerance band: books either close or refuse. So we
// walk the approval back via probeUnapprove and report the specific
// violation. Books end up no worse than pre-commit either way.
async function autoUnapprove(s: State): Promise<Partial<State>> {
  const expected = s.expectedDeposit ?? 0;
  const post     = s.postGridState ?? { approvalStatus: 'unknown', totalDeposit: 0, overShort: 0 };
  const totalDep = post.totalDeposit ?? 0;
  const overShort = post.overShort   ?? 0;
  const depositDrift = totalDep  - expected;
  const isPhantomDeposit = Math.abs(depositDrift) > 0.005;
  const isOperVariance   = Math.abs(overShort)    > 0.005;

  // Compose a reason that names BOTH violations when both are present.
  const violations: string[] = [];
  if (isPhantomDeposit) violations.push(`totalDeposit=$${totalDep.toFixed(2)} ≠ expected $${expected.toFixed(2)} (Δ $${depositDrift.toFixed(2)}) — typing did not propagate to journal`);
  if (isOperVariance)   violations.push(`overShort=$${overShort.toFixed(2)} ≠ $0 — cash drawer doesn't close (operational variance, investigate at store)`);
  const violationDetail = violations.join('; ');

  console.log(`[commit-graph] ${s.location}: STRICT-ZERO VIOLATION — ${violationDetail}. Auto-unapproving.`);

  try {
    const result  = await probeUnapprove(s.date, s.location);
    const verdict = (result as any)?.verdict;
    if (verdict === 'UNAPPROVED') {
      return {
        unapproveResult: result,
        outcome:         'failed',
        reasonCode:      'phantom_shortage_unapproved',
        reason:          `commit refused (strict-zero violation): ${violationDetail}. Auto-unapproved to restore pre-commit state; books are unchanged from before this commit.`,
      };
    }
    return {
      unapproveResult: result,
      outcome:         'failed',
      reasonCode:      'phantom_shortage_unapprove_failed',
      reason:          `CRITICAL: commit committed Approved with strict-zero violation (${violationDetail}) AND auto-unapprove did not succeed (verdict=${verdict ?? 'unknown'}). Manual unapprove required in R365.`,
    };
  } catch (err: any) {
    return {
      outcome:    'failed',
      reasonCode: 'phantom_shortage_unapprove_failed',
      reason:     `CRITICAL: commit committed Approved with strict-zero violation (${violationDetail}) AND auto-unapprove threw: ${err?.message ?? err}. Manual unapprove required in R365.`,
    };
  }
}

/**
 * Write through the just-approved row state to the per-bakery R365 snapshot
 * collection. Called only on `outcome=saved` from `completeAudit`.
 *
 * Writes ONLY the fields the dashboard reads (status, totalDeposit, overShort)
 * plus `updatedAt` so the read path's freshness check sees a recent value.
 * Audit-trail fields (approvedBy, approvedOn from R365's own clock) are left
 * to the next poller scrape — we don't fabricate R365 timestamps.
 *
 * Best-effort: any error here is logged and swallowed. The audit row already
 * records the source-of-truth outcome; the mirror is purely a UX win.
 */
async function mirrorApprovedToBakeryR365(s: State): Promise<void> {
  if (!s.postGridState) return;
  try {
    const col = await r365Col(s.location);
    const _id = `${s.location}__${s.date}`;
    const res = await col.updateOne(
      { _id },
      {
        $set: {
          status:        'Approved',           // dashboard filter reads this
          totalDeposit:  s.postGridState.totalDeposit ?? 0,
          overShort:     s.postGridState.overShort    ?? 0,
          updatedAt:     new Date(),
        },
      },
    );
    if (res.matchedCount === 0) {
      console.warn(`[commit-graph] ${s.location} ${s.date}: mirror miss (no doc with _id=${_id} — poller probably hasn't seen this row yet)`);
    } else {
      console.log(`[commit-graph] ${s.location} ${s.date}: mirrored Approved/totalDeposit=$${(s.postGridState.totalDeposit ?? 0).toFixed(2)}/overShort=$${(s.postGridState.overShort ?? 0).toFixed(2)} into bakery_${s.location.toLowerCase().replace(/\s+/g, '_')}_r365`);
    }
  } catch (err: any) {
    console.warn(`[commit-graph] ${s.location} ${s.date}: bakery-r365 mirror failed (audit is canonical, this is a UX-only write): ${err?.message ?? err}`);
  }
}

async function completeAudit(s: State): Promise<Partial<State>> {
  if (s.auditEventId == null) return {};   // graph aborted before audit was opened
  const status:       'saved' | 'failed' = s.outcome === 'saved' ? 'saved' : 'failed';
  const reasonCode    = s.reasonCode ?? (status === 'saved' ? 'saved' : 'unknown');
  const errorMessage  = status === 'failed' ? (s.reason ?? null) : null;

  // Retry transient Mongo failures (3 attempts, 200 ms / 600 ms / 1.8 s backoff).
  // Worst case: ~2.6 s added latency on a degraded primary failover. If all
  // three fail, we cannot lie about audit persistence — see the override below.
  let lastErr: any = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await completeApprovalAttempt(s.auditEventId, status, reasonCode, errorMessage);
      // Eager mirror — on a successful save, propagate the post-approve grid
      // state into the per-bakery R365 snapshot so the dashboard's next
      // /workflow/stream call doesn't show this row as "In Progress" again.
      //
      // Background: the dashboard reads bakery_<slug>_r365 (refreshed by the
      // poller every 60 min) and filters on `status.toLowerCase().includes
      // ('progress')`. R365 itself flips to Approved synchronously when the
      // vision agent saves the form, but Mongo lags by up to 60 min. Without
      // this write-through, the operator sees their just-approved row
      // immediately re-listed and has to wait an hour for it to disappear.
      //
      // Best-effort: a failure here does NOT fail the commit (the audit row
      // already records the outcome of record). It just means the operator
      // sees the lag they would have seen before this fix.
      if (status === 'saved' && s.postGridState) await mirrorApprovedToBakeryR365(s);
      return {};   // audit persisted; outcome unchanged
    } catch (err: any) {
      lastErr = err;
      console.error(`[commit-graph] ${s.location}: audit persist attempt ${attempt}/3 failed: ${err?.message ?? err}`);
      if (attempt < 3) await new Promise(r => setTimeout(r, 200 * Math.pow(3, attempt - 1)));
    }
  }

  // All 3 attempts failed. Two cases:
  //   (a) status was 'saved' — R365 is Approved but we have no audit trail.
  //       We MUST NOT report 'saved' to the caller; that would be a lie that
  //       defeats the chain-of-custody guarantee. Flip outcome to 'failed'
  //       with a specific code so the operator knows to verify R365 manually
  //       (and not re-approve, which would crash with "no transactions").
  //   (b) status was already 'failed' — compounded failure; surface the same
  //       audit_persist_failed code so the dashboard can flag it.
  const wasSaved = status === 'saved';
  const baseMsg  = wasSaved
    ? `R365 row may already be Approved (commit graph reached saved state) but the audit event ${s.auditEventId} could not be persisted after 3 retries. DO NOT re-approve — verify in R365 directly and complete the audit manually.`
    : `Commit failed (${reasonCode}) AND audit event ${s.auditEventId} could not be persisted after 3 retries.`;
  return {
    outcome:    'failed',
    reasonCode: 'audit_persist_failed',
    reason:     `${baseMsg} Last Mongo error: ${lastErr?.message ?? lastErr}`,
  };
}

// ─── Routers ───────────────────────────────────────────────────────────────
//
// One conditional edge after each node: if the node set outcome='failed',
// jump to complete_audit; otherwise continue. This is the "every transition
// is explicit" property the imperative chain didn't have.

function continueOrAbort(next: string) {
  return (s: State) => (s.outcome === 'failed' ? 'complete_audit' : next);
}

// ─── Compile + run ─────────────────────────────────────────────────────────

let compiled: ReturnType<ReturnType<typeof buildGraph>['compile']> | null = null;

// Exported so scripts/draw-dss-commit-graph.ts can compile + render
// the graph for visual inspection. Production code uses the singleton
// `compiled` below.
export function buildGraph() {
  // Router after verify_grid. Three branches:
  //   • outcome='failed'         → complete_audit (status didn't flip; hard fail)
  //   • strictZeroPassed=true    → snapshot_post (proceed to invariant check)
  //   • strictZeroPassed=false   → auto_unapprove (grid-level violation; legacy path)
  const afterVerifyGrid = (s: State): string => {
    if (s.outcome === 'failed') return 'complete_audit';
    if (s.strictZeroPassed)     return 'snapshot_post';
    return 'auto_unapprove';
  };

  // Router after assert_invariants. Two branches:
  //   • outcome='saved'    → complete_audit (all invariants passed)
  //   • otherwise          → auto_unapprove (invariant violation; walk back)
  const afterAssertInvariants = (s: State): string => {
    if (s.outcome === 'saved') return 'complete_audit';
    return 'auto_unapprove';
  };

  return new StateGraph(CommitState)
    .addNode('run_gate',              runGate)
    .addNode('diff_against_preview',  diffAgainstPreview)
    .addNode('record_audit_pending',  recordAuditPending)
    .addNode('navigate_to_form',      navigateToForm)
    .addNode('snapshot_pre',          snapshotPre)
    .addNode('type_deposit',          typeDeposit)
    .addNode('vision_approve',        visionApprove)
    .addNode('verify_grid',           verifyGrid)
    .addNode('snapshot_post',         snapshotPost)
    .addNode('assert_invariants',     assertInvariants)
    .addNode('auto_unapprove',        autoUnapprove)
    .addNode('complete_audit',        completeAudit)
    .addEdge(START, 'run_gate')
    .addConditionalEdges('run_gate',             continueOrAbort('diff_against_preview'),  ['diff_against_preview', 'complete_audit'])
    .addConditionalEdges('diff_against_preview', continueOrAbort('record_audit_pending'),  ['record_audit_pending', 'complete_audit'])
    .addConditionalEdges('record_audit_pending', continueOrAbort('navigate_to_form'),      ['navigate_to_form', 'complete_audit'])
    .addConditionalEdges('navigate_to_form',     continueOrAbort('snapshot_pre'),          ['snapshot_pre', 'complete_audit'])
    .addConditionalEdges('snapshot_pre',         continueOrAbort('type_deposit'),          ['type_deposit', 'complete_audit'])
    .addConditionalEdges('type_deposit',         continueOrAbort('vision_approve'),        ['vision_approve', 'complete_audit'])
    .addConditionalEdges('vision_approve',       continueOrAbort('verify_grid'),           ['verify_grid', 'complete_audit'])
    .addConditionalEdges('verify_grid',          afterVerifyGrid,                          ['complete_audit', 'snapshot_post', 'auto_unapprove'])
    .addConditionalEdges('snapshot_post',        continueOrAbort('assert_invariants'),     ['assert_invariants', 'complete_audit'])
    .addConditionalEdges('assert_invariants',    afterAssertInvariants,                    ['complete_audit', 'auto_unapprove'])
    .addEdge('auto_unapprove',  'complete_audit')
    .addEdge('complete_audit',  END);
}

export async function runDSSCommitGraph(input: CommitGraphInput): Promise<CommitGraphResult> {
  if (!compiled) compiled = buildGraph().compile();
  const initial: State = {
    date:                input.date,
    location:            input.location,
    formUrl:             input.formUrl,
    user:                input.user,
    previewedAccounting: input.previewedAccounting,
    source:              input.source,
    bulkBatchId:         input.bulkBatchId ?? null,
    bulkBatchSize:       input.bulkBatchSize ?? 1,
    page:                input.page,
    sink:                input.sink,
    gateResult:          null,
    expectedDeposit:     null,
    auditEventId:        null,
    typeRun:             null,
    approveRun:          null,
    finalApprovalStatus: null,
    postGridState:       null,
    unapproveResult:     null,
    snapshotPre:         null,
    snapshotPost:        null,
    strictZeroPassed:    false,
    outcome:             null,
    reasonCode:          null,
    reason:              null,
  };

  const final = await compiled.invoke(initial);

  // The graph always reaches complete_audit before END, and complete_audit
  // never modifies outcome — it just persists. So `outcome` reflects the
  // verdict from whichever node terminated the success path.
  const outcome: CommitOutcome = final.outcome === 'saved' ? 'saved' : 'failed';
  return {
    outcome,
    reasonCode:          final.reasonCode ?? (outcome === 'saved' ? 'saved' : 'broken_form'),
    reason:              final.reason ?? (outcome === 'saved' ? 'committed' : 'unknown failure'),
    finalApprovalStatus: final.finalApprovalStatus ?? undefined,
    auditEventId:        final.auditEventId        ?? undefined,
    typeRun:             final.typeRun             ?? undefined,
    approveRun:          final.approveRun          ?? undefined,
    finalAccounting:     final.gateResult?.diagnostics,
    postGridState:       final.postGridState       ?? undefined,
    unapproveResult:     final.unapproveResult     ?? undefined,
  };
}
