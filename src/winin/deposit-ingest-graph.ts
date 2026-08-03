// Per-email deposit-ingest LangGraph.
//
// Rule (Travis 2026-05-13): every deterministic Winin procedure runs as a
// LangGraph state machine, not an imperative loop. This file is the
// EMAIL → PROPOSAL pipeline. The outer poller in `src/winin/poller.ts` runs
// one graph instance per email; this graph is the procedure.
//
// Sister to:
//   • src/reconciliation/dss-commit-graph.ts — DSS approval commit
//   • src/winin/deposit-graph.ts             — Winin IWCS execution
//
// ── Topology ───────────────────────────────────────────────────────────────
//
//                        ┌─ outcome=quarantined ─┐
//                        │                       │
//                  route_email                   │
//                        │                       │
//                        ▼                       │
//                  parse_email ── outcome=parse_failed ─┐
//                        │                              │
//                        ▼                              │
//                check_idempotency ── outcome=duplicate ┤
//                        │                              │
//                        ▼                              │
//             verify_customer (best-effort) ────────────┤
//                        │                              │
//                        ▼                              │
//                 submit_proposal ── outcome=submit_failed ┤
//                        │                              │
//                        ▼                              │
//                 mark_email_read (best-effort)         │
//                        │                              │
//                        └────────────►  complete  ◄────┘
//                                       (terminal)
//
// Every non-terminal node has exactly ONE failure transition: straight to
// `complete` with a typed outcome. complete is the single point of truth
// for the graph's verdict — same shape as the DSS commit graph.
//
// All side effects are scoped to one node each:
//   • verify_customer     — calls the Citrix sidecar /verify (best-effort;
//                           failure leaves wallet=null and the proposal
//                           still gets created — Approve will retry the
//                           lookup later)
//   • submit_proposal     — writes to winin_customers.transactions[]
//                           with wallet pre-populated when verify
//                           succeeded
//   • mark_email_read     — modifies Gmail labels (best-effort; failure does
//                           NOT change the deposit-ingest outcome because
//                           the proposal is already durably stored)
//
// mark_email_read failure is intentional: if we couldn't update the Gmail
// label but the proposal write succeeded, the system is in a consistent
// state — the next process-now click would re-pull this email, hit
// check_idempotency, and short-circuit to `duplicate` without doing
// anything destructive. So the outcome is recorded as `saved_unread`
// (success with a warning) rather than `submit_failed`.

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { routeDepositEmail } from './source-router.js';
import { parseDepositEmail } from './parser.js';
import { getProposal, submitProposal, submitProposalAwaitingLookup } from './store.js';
import { retryWithBackoff } from './retry.js';
import { verifyCustomerWithSelfHeal, shouldRetryIwcsCall, isAuthLatchTrippedSignature, isStorefrontAuthFailedSignature, walletReadIsConclusive } from './iwcs-driver.js';
import { phoneHasIwcsHistory } from './known-customers.js';
import type { ParseResult } from './parser.js';
import type { DepositSource } from './types.js';
import type { WalletReceipt } from './iwcs-driver.js';

// ─── Public types ───────────────────────────────────────────────────────────

export type IngestOutcome =
  | 'created'              // new proposal written, email marked read
  | 'updated'              // existing pending proposal updated, email marked read
  | 'saved_unread'         // proposal written but Gmail mark-read failed; safe — idempotency catches the re-pull
  | 'quarantined'          // sender domain unknown — Gmail label NOT changed (preserve for ops review)
  | 'parse_failed'         // routed but parser couldn't extract structured fields
  | 'duplicate'            // already exists in terminal state — skip
  | 'submit_failed'        // proposal write threw
  | 'refund_recognized';   // outgoing refund subject parsed; no customer attribution attempted yet
                            // (refunds carry no phone in the subject — see parser.ts).
                            // Email is marked read so it doesn't reappear next sweep.

export interface IngestInput {
  /** Stable Gmail message-ID (UUID-shaped, RFC 5322). Idempotency key. */
  messageId:  string;
  /** Sender header, unmodified. Drives source routing. */
  from:       string;
  /** Subject line, unmodified. Drives parsing. */
  subject:    string;
  /** Email body. Stored verbatim on the proposal for audit. */
  body:       string;
  /** ISO timestamp the email was received. Sets receivedAt on the proposal. */
  receivedAt: string;
  /** Callback the mark_email_read node invokes. Async; throws on failure.
   *  Injected because the graph is unit-testable without Gmail. */
  markRead:   (messageId: string) => Promise<void>;
}

export interface IngestResult {
  outcome:    IngestOutcome;
  reason:     string;          // human-readable; lands in the dashboard's outcomes table
  source?:    DepositSource;   // set once routed (regardless of later outcome)
  proposalId?: string;         // set once a proposal exists (created/updated/duplicate/saved_unread)
}

// ─── State ──────────────────────────────────────────────────────────────────

const IngestState = Annotation.Root({
  // Inputs (immutable for the run)
  input: Annotation<IngestInput>(),

  // Computed by route_email
  source:        Annotation<DepositSource | null>(),
  routeReason:   Annotation<string | null>(),

  // Computed by parse_email
  parsed:        Annotation<ParseResult | null>(),

  // Computed by verify_customer (best-effort sidecar /verify lookup).
  // Either the receipt or an error string — never both, never neither.
  // submit_proposal consumes whichever is set: receipt → wallet populated,
  // error → wallet=null with the error stashed (so the dashboard can
  // surface "sidecar unreachable" vs "phone not in IWCS").
  walletLookup:      Annotation<WalletReceipt | null>(),
  walletLookupError: Annotation<string | null>(),

  // Computed by submit_proposal
  proposalId:    Annotation<string | null>(),
  wasUpdate:     Annotation<boolean>(),

  // Mark-read result (warning, not failure)
  markReadError: Annotation<string | null>(),

  // Outcome (terminal — set by exactly one node)
  outcome: Annotation<IngestOutcome | null>(),
  reason:  Annotation<string | null>(),
});

type State = typeof IngestState.State;

// ─── Nodes ──────────────────────────────────────────────────────────────────

async function routeEmail(s: State): Promise<Partial<State>> {
  const v = routeDepositEmail({
    message_id:  s.input.messageId,
    thread_id:   '',
    from:        s.input.from,
    subject:     s.input.subject,
    raw_eml:     '',
    received_at: s.input.receivedAt,
  } as any);
  if (!v.source) {
    return {
      source:      null,
      routeReason: v.quarantine ?? 'unknown_sender',
      outcome:     'quarantined',
      reason:      `sender did not match any known deposit source (quarantine: ${v.quarantine ?? 'unknown_sender'})`,
    };
  }
  return { source: v.source, routeReason: null };
}

async function parseEmail(s: State): Promise<Partial<State>> {
  if (!s.source) {
    // Should never happen — router guarded this; defensive belt.
    return { outcome: 'parse_failed', reason: 'parse_email reached with no source (router-state bug)' };
  }
  const r = parseDepositEmail({
    source:     s.source,
    subject:    s.input.subject,
    body:       s.input.body,
    receivedAt: s.input.receivedAt,
  });
  if (!r.ok) {
    return {
      parsed:  r,
      outcome: 'parse_failed',
      reason:  `${r.reason}: ${r.detail}`,
    };
  }
  // Refund branch: the email is recognized + parsed but it's outgoing money,
  // not an incoming deposit. No phone in the subject means we can't FK to a
  // customer without a name-match step (deferred — see corresponding task).
  // For now: mark the email read so it doesn't re-process, emit a typed
  // outcome so the dashboard counts refunds separately from real failures.
  if (r.type === 'refund') {
    try {
      await s.input.markRead(s.input.messageId);
    } catch (err: any) {
      // Best-effort; on failure the email re-appears next sweep but the
      // outcome is still informationally `refund_recognized`.
      return {
        parsed:        r,
        markReadError: err?.message ?? String(err),
        outcome:       'refund_recognized',
        reason:        `refund recognized ("${s.input.subject.slice(0, 80)}"); customer-attribution deferred. Gmail mark-read failed: ${err?.message ?? err}`,
      };
    }
    return {
      parsed:  r,
      outcome: 'refund_recognized',
      reason:  `refund recognized ("${s.input.subject.slice(0, 80)}"); customer-attribution deferred. Email marked read.`,
    };
  }
  return { parsed: r };
}

async function checkIdempotency(s: State): Promise<Partial<State>> {
  // Idempotency: a proposal already exists with _id = "winin-<messageId>".
  // Terminal states (approved/executed/rejected/failed) MUST short-circuit
  // here — re-processing would either replay an already-approved row or
  // overwrite a deliberate rejection. Pending rows are safe to overwrite
  // (submit_proposal will update in place).
  //
  // Pattern A retry: Mongo read is fully idempotent; transient connection
  // blips retry 3× with backoff before surfacing as a graph failure.
  const existing = await retryWithBackoff(
    () => getProposal(`winin-${s.input.messageId}`),
    { label: `check_idempotency ${s.input.messageId}` },
  );
  if (existing && existing.status !== 'pending') {
    return {
      proposalId: existing._id,
      outcome:    'duplicate',
      reason:     `proposal ${existing._id} already exists in terminal state "${existing.status}"; skipping`,
    };
  }
  return {};   // either non-existent (will create) or pending (will update)
}

/**
 * verify_customer (best-effort) — call the Citrix sidecar's /verify endpoint
 * RIGHT NOW (not deferred to Approve) so the dashboard shows the live IWCS
 * state for every pending row as it lands. Without this node, every newly-
 * ingested proposal sits with `wallet.customer = null` until the operator
 * clicks Approve — which is what the dashboard was displaying as
 * "⚠ phone not in IWCS" on rows that ARE in IWCS.
 *
 * Best-effort by design:
 *   • Sidecar down → set walletLookupError, leave walletLookup=null,
 *     continue to submit_proposal. The Approve LangGraph will retry
 *     the lookup later.
 *   • Customer genuinely not in IWCS → sidecar returns a receipt with
 *     customer=null, balance=null. That's still a SUCCESSFUL lookup —
 *     just one whose answer is "not found." Stash it as walletLookup
 *     so submit_proposal can record the null on the proposal (the UI
 *     shows "phone not in IWCS" correctly, and a future re-ingest
 *     won't waste another sidecar call).
 *   • Network blip → Pattern A retry 3× before giving up.
 *
 * This node MUST NOT fail the graph. The proposal is the source of truth
 * for the deposit-email-was-received fact; the wallet lookup is just an
 * enrichment.
 */
async function verifyCustomerAtIngest(s: State): Promise<Partial<State>> {
  if (!s.parsed || !s.parsed.ok || s.parsed.type !== 'deposit') {
    // Refund branch terminated upstream; nothing to verify.
    return {};
  }
  const phone = s.parsed.extracted.phone;
  try {
    // Self-healing wrapper: on the first "logged out" sidecar signature
    // (Playwright timeout on the IWCS #username locator), it auto-triggers
    // /iwcs-full-login and retries the verify ONCE. Other failure modes
    // (network, generic 500) flow through to the existing 3× backoff retry.
    //
    // Fast-fail on the AuthFailureLatch — the sidecar's one-strike-and-
    // disable safety mechanism. When tripped, every retry returns the
    // same 503; retrying 3× wastes ~90s per email and stalls the
    // poller. shouldRetryIwcsCall returns false on that signature so
    // we surface immediately.
    const receipt = await retryWithBackoff(
      () => verifyCustomerWithSelfHeal(phone),
      {
        attempts:     3,
        backoffMs:    500,
        backoffFactor:2.5,
        label:        `verify_customer_at_ingest ${phone}`,
        shouldRetry:  shouldRetryIwcsCall,
      },
    );
    return { walletLookup: receipt, walletLookupError: null };
  } catch (err: any) {
    // Sidecar unreachable, NotImplementedDriver, timeout, etc. Don't fail
    // the graph — the proposal still gets created with wallet=null and
    // the Approve flow's own verify_customer node will retry the lookup.
    //
    // Tag latch state explicitly so the dashboard can surface it
    // distinctly from generic sidecar failures.
    const msg = err?.message ?? String(err);
    // Two dedicated tags so the dashboard can surface these distinctly from
    // generic sidecar failures. Latch = needs sidecar restart;
    // storefront-auth = needs Secret Manager rotation. Both are non-retryable
    // and the dashboard should NOT show a "retry" affordance for them.
    let prefix = '';
    if (isAuthLatchTrippedSignature(err))      prefix = '[AUTH_LATCH_TRIPPED] ';
    else if (isStorefrontAuthFailedSignature(err)) prefix = '[STOREFRONT_AUTH_FAILED] ';
    return {
      walletLookup:      null,
      walletLookupError: `${prefix}${msg}`,
    };
  }
}

async function submitProposalNode(s: State): Promise<Partial<State>> {
  if (!s.parsed || !s.parsed.ok) {
    return { outcome: 'submit_failed', reason: 'submit_proposal reached without parsed fields (state-machine bug)' };
  }
  // Pattern A retry on both reads — both Mongo, both idempotent. Both
  // store helpers are upserts keyed on a stable _id, so re-running on a
  // transient blip produces the same final state.
  // The shouldRetry predicate fast-fails on validation errors (e.g.
  // phone-doesn't-match) because retrying won't change the input.
  const isValidationError = (err: any) => {
    const msg = String(err?.message ?? err);
    return /required|must be|exceeds|Invalid date|wallet\.phone must match/.test(msg);
  };
  // Capture parsed locally so TypeScript can narrow within the retry closure.
  const parsed = s.parsed;

  // Choose the autonomous-mode or deferred-lookup variant based on whether
  // verify_customer landed a real receipt:
  //
  //   • walletLookup != null  → autonomous submitProposal.
  //     Reads the wallet, computes match, AUTO-APPROVES on match and
  //     AUTO-REJECTS on mismatch (per the 2026-05-09 directive
  //     "remove human-in-the-loop from the deposit path"). This is what
  //     restores the autonomous flow that was inadvertently bypassed
  //     when the ingest graph called submitProposalAwaitingLookup
  //     unconditionally — the root cause of the "$198K · 4,360 backlog"
  //     pile-up (every row stuck at status=pending with match=unverified).
  //
  //   • walletLookup == null  → submitProposalAwaitingLookup.
  //     Sidecar was unreachable or the driver isn't live. Proposal lands
  //     as status=pending with match=unverified so the operator (or a
  //     future re-ingest pass) can dispose of it once IWCS is available.
  //
  // Failures fall back to the deferred path so the proposal is at least
  // durably stored — the row can be re-dispositioned later via re-ingest
  // or a Carlos-driven Approve.
  try {
    const before = await retryWithBackoff(
      () => getProposal(`winin-${s.input.messageId}`),
      { label: `submit_proposal read ${s.input.messageId}` },
    );

    const baseInput = {
      emailId:      s.input.messageId,
      emailFrom:    s.input.from,
      emailSubject: s.input.subject,
      receivedAt:   s.input.receivedAt,
      extracted:    parsed.extracted,
    };

    // Corroborate a "not found" against the lakehouse mirror BEFORE building
    // the wallet — the object literal below is built inside a sync callback.
    // Never throws; an unreadable mirror yields false, which changes nothing.
    const lookupContradicted =
      !!s.walletLookup && s.walletLookup.customer === null
        ? await phoneHasIwcsHistory(parsed.extracted.phone).catch(() => false)
        : false;
    if (lookupContradicted) {
      console.warn(
        `[winin-ingest] LOOKUP CONTRADICTED for ${parsed.extracted.phone}: IWCS read returned ` +
        `no customer, but the lakehouse mirror holds IWCS history for that phone. ` +
        `Treating the read as inconclusive (held), not as an absence.`,
      );
    }
    const doc = s.walletLookup
      ? await retryWithBackoff(
          () => submitProposal({
            ...baseInput,
            wallet: {
              phone:    parsed.extracted.phone,
              customer: s.walletLookup!.customer,
              balance:  s.walletLookup!.balance,
              // Conclusiveness requires POSITIVE evidence — a customer we
              // actually read. A null customer is an unknown (not enrolled OR
              // ambiguous OR a silently-empty search) and must not reach
              // computeMatch's reject branch. See walletReadIsConclusive in
              // ./iwcs-driver.ts for the measurement that forced this.
              verified: walletReadIsConclusive(s.walletLookup!),
              // Corroboration, recorded for measurement. When the lookup says
              // "not found" but the lakehouse mirror holds IWCS history for the
              // phone, the READER is wrong, not the customer absent. Measured:
              // 26 of 27 not-found verdicts were contradicted this way.
              ...(lookupContradicted ? { lookupContradicted: true } : {}),
            },
          }),
          { label: `submit_proposal write (autonomous) ${s.input.messageId}`, shouldRetry: (err) => !isValidationError(err) },
        )
      : await retryWithBackoff(
          () => submitProposalAwaitingLookup({
            ...baseInput,
            wallet: { phone: parsed.extracted.phone, customer: null, balance: null },
          }),
          { label: `submit_proposal write (deferred) ${s.input.messageId}`, shouldRetry: (err) => !isValidationError(err) },
        );

    return {
      proposalId: doc._id,
      wasUpdate:  Boolean(before),
    };
  } catch (err: any) {
    return {
      outcome: 'submit_failed',
      reason:  `submitProposal threw after retries: ${err?.message ?? err}`,
    };
  }
}

async function markEmailRead(s: State): Promise<Partial<State>> {
  // Pattern A retry on the Gmail API call: removing the UNREAD label is
  // idempotent (a second call is a no-op), so transient 429/503 retries
  // 3× before surfacing. Note: graceful degradation to `saved_unread` is
  // preserved — if all 3 retries exhaust, the proposal is already durably
  // stored and the next poll cycle will short-circuit via check_idempotency.
  try {
    await retryWithBackoff(
      () => s.input.markRead(s.input.messageId),
      { label: `mark_email_read ${s.input.messageId}` },
    );
    return {
      outcome: s.wasUpdate ? 'updated' : 'created',
      reason:  s.wasUpdate ? 'pending proposal updated in place' : 'new pending proposal created',
    };
  } catch (err: any) {
    return {
      markReadError: err?.message ?? String(err),
      outcome:       'saved_unread',
      reason:        `proposal saved but Gmail mark-read failed after retries: ${err?.message ?? err}. Next process-now will short-circuit via idempotency.`,
    };
  }
}

// ─── Routers ────────────────────────────────────────────────────────────────

function continueOrEnd(next: string): (s: State) => string {
  return (s: State) => (s.outcome != null ? END : next);
}

// ─── Graph builder ──────────────────────────────────────────────────────────

export function buildIngestGraph() {
  return new StateGraph(IngestState)
    .addNode('route_email',       routeEmail)
    .addNode('parse_email',       parseEmail)
    .addNode('check_idempotency', checkIdempotency)
    .addNode('verify_customer',   verifyCustomerAtIngest)
    .addNode('submit_proposal',   submitProposalNode)
    .addNode('mark_email_read',   markEmailRead)
    .addEdge(START, 'route_email')
    .addConditionalEdges('route_email',       continueOrEnd('parse_email'),       ['parse_email',       END])
    .addConditionalEdges('parse_email',       continueOrEnd('check_idempotency'), ['check_idempotency', END])
    .addConditionalEdges('check_idempotency', continueOrEnd('verify_customer'),   ['verify_customer',   END])
    // verify_customer is best-effort: it never sets `outcome`, so the
    // router always continues to submit_proposal. Failures stash an error
    // in `walletLookupError` and submit_proposal still runs with wallet=null.
    .addConditionalEdges('verify_customer',   continueOrEnd('submit_proposal'),   ['submit_proposal',   END])
    .addConditionalEdges('submit_proposal',   continueOrEnd('mark_email_read'),   ['mark_email_read',   END])
    .addEdge('mark_email_read', END);
}

// ─── Public entry ──────────────────────────────────────────────────────────

let _compiled: ReturnType<ReturnType<typeof buildIngestGraph>['compile']> | null = null;
function getCompiledGraph() {
  if (!_compiled) _compiled = buildIngestGraph().compile();
  return _compiled;
}

/**
 * Run the ingest graph for one email. Returns the terminal outcome.
 *
 * Safe to call concurrently — each invocation gets its own state. The Mongo
 * writes use the emailId as the idempotency key so two concurrent ingests of
 * the same message produce the same final state (one wins the race, the
 * other hits `duplicate` or upserts identical fields).
 */
export async function runDepositIngestGraph(input: IngestInput): Promise<IngestResult> {
  const final = await getCompiledGraph().invoke({ input });
  return {
    outcome:    final.outcome ?? 'submit_failed',         // terminal-state guard
    reason:     final.reason  ?? 'no terminal reason set (graph bug)',
    source:     final.source  ?? undefined,
    proposalId: final.proposalId ?? undefined,
  };
}
