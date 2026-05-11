// Winin deposit graph — LangGraph state machine for the IWCS Top-Up Agent.
//
// This is the only novel-logic component in the Winin pipeline (everything
// else — inbox listener, source router, parsers, idempotency, queue,
// confirmation replier, operator console — is plumbing).
//
// Twelve typed nodes. One router per node. One terminal edge to END.
// No back-edges, no loops, no shared mutable state between locations.
//
// Mirrors `src/reconciliation/dss-commit-graph.ts` for CAO. Inherits the
// V1 (structured reasonCode persisted to audit log) and V2 (3-retry +
// audit_persist_failed escalation) semantics shipped today.
//
// Evidence anchors live in `docs/winin-deposit-graph.md` and in the test
// comments at `tests/winin-deposit-graph.test.ts`. Do not change a
// guardrail's behavior without updating both.

import { Annotation, StateGraph, START, END } from '@langchain/langgraph';
import {
  recordDepositAttempt,
  completeDepositAttempt,
} from './audit_store.js';
import {
  connectVpn,
  launchCitrix,
  launchIwcs,
  findCustomerByPhone,
  readCustomerBalance,
  navigateAdjustFunds,
  openTopUpForm,
  currentScreenTitle,
  fillTopUpForm,
  submitTopUp,
  readLedgerRef,
} from './iwcs-driver.js';
import type {
  DepositCandidate,
  DepositGraphInput,
  DepositGraphResult,
  IwcsCustomerRecord,
  WininDepositReason,
} from './types.js';

// ─── State annotation ──────────────────────────────────────────────────────

const DepositState = Annotation.Root({
  // Inputs (immutable per run)
  candidate:    Annotation<DepositCandidate>(),
  operatorMemo: Annotation<string>(),
  user:         Annotation<{ userId: string; name: string; email: string }>(),

  // Computed
  auditEventId:   Annotation<string | null>(),
  citrixSession:  Annotation<string | null>(),
  iwcsPage:       Annotation<string | null>(),
  iwcsCustomer:   Annotation<IwcsCustomerRecord | null>(),
  balanceBefore:  Annotation<number | null>(),
  balanceAfter:   Annotation<number | null>(),
  ledgerRef:      Annotation<string | null>(),
  screenshotUri:  Annotation<string | null>(),

  // Terminal
  outcome:    Annotation<'saved' | 'failed' | 'quarantined' | null>(),
  reasonCode: Annotation<WininDepositReason | null>(),
  reason:     Annotation<string | null>(),
});

type State = typeof DepositState.State;

// Strict-zero tolerance — same as CAO. Half a cent.
const STRICT_ZERO_EPSILON = 0.005;

// ─── Node 1 — runGate ──────────────────────────────────────────────────────
//
// Refuses if operatorMemo is unset or equals Carlos's personal nickname.
// Memo 20260318 182145:95-96 establishes "deal approved" as Carlos's
// personal nickname; the bot must have its own. Architecture.md §3.F.5
// requires fail-closed default.

async function runGate(s: State): Promise<Partial<State>> {
  const memo = (s.operatorMemo ?? '').trim();
  if (memo === '') {
    return {
      outcome:    'failed',
      reasonCode: 'operator_memo_unset',
      reason:     'WININ_OPERATOR_MEMO env is not set. The bot needs an assigned nickname from Carlos before it can write to IWCS.',
    };
  }
  if (memo.toLowerCase() === 'deal approved') {
    return {
      outcome:    'failed',
      reasonCode: 'operator_memo_unset',
      reason:     'operatorMemo is set to "deal approved" — that is Carlos\'s personal nickname (memo 20260318 182145:95-96). The bot must have its own distinct nickname so audit trails distinguish bot-credited from human-approved deposits.',
    };
  }
  return {};   // pass-through
}

// ─── Node 2 — recordAuditPending ────────────────────────────────────────────
//
// Pre-write a 'pending' row to winin_deposit_events. If Mongo is down,
// abort BEFORE touching Citrix. V2 (CAO 4cba771) pattern: no IWCS write
// without a corresponding audit trail.

async function recordAuditPending(s: State): Promise<Partial<State>> {
  try {
    const id = await recordDepositAttempt({
      transaction_ref:      s.candidate.transaction_ref,
      source:               s.candidate.source,
      raw_email_id:         s.candidate.raw_email_id,
      customer_phone:       s.candidate.customer_phone,
      customer_name_email:  s.candidate.customer_name,
      amount_cents:         s.candidate.amount_cents,
      approvedBy:           s.user.userId,
      approvedByName:       s.user.name,
      approvedByEmail:      s.user.email,
      operatorMemo:         s.operatorMemo,
    });
    return { auditEventId: id };
  } catch (err: any) {
    return {
      outcome:    'failed',
      reasonCode: 'audit_pending_failed',
      reason:     `failed to record pending audit event: ${err?.message ?? err}`,
    };
  }
}

// ─── Nodes 3-5 — connectivity layer ────────────────────────────────────────

async function vpnNode(_s: State): Promise<Partial<State>> {
  const r = await connectVpn();
  if (!r.ok) {
    return {
      outcome:    'failed',
      reasonCode: 'vpn_failed',
      reason:     `VPN connection failed: ${r.error}`,
    };
  }
  return {};
}

async function citrixNode(_s: State): Promise<Partial<State>> {
  const r = await launchCitrix();
  if (!r.ok) {
    return {
      outcome:    'failed',
      reasonCode: 'citrix_failed',
      reason:     `Citrix Workspace launch failed: ${r.error}`,
    };
  }
  return { citrixSession: r.data?.session ?? null };
}

async function iwcsNode(_s: State): Promise<Partial<State>> {
  const r = await launchIwcs();
  if (!r.ok) {
    return {
      outcome:    'failed',
      reasonCode: 'iwcs_launch_failed',
      reason:     `IWCS application launch failed: ${r.error}`,
    };
  }
  return { iwcsPage: r.data?.page ?? null };
}

// ─── Node 6 — lookupCustomer (phone-only) ──────────────────────────────────
//
// Anti-requirement §4.6.2: never look up by name. Always
// candidate.customer_phone. Also reads balance for the post-submit
// strict-zero delta check.

async function lookupCustomerNode(s: State): Promise<Partial<State>> {
  const page = s.iwcsPage ?? '';
  const customer = await findCustomerByPhone(page, s.candidate.customer_phone);
  if (!customer) {
    return {
      outcome:    'failed',
      reasonCode: 'customer_not_found',
      reason:     `IWCS has no customer record for phone ${s.candidate.customer_phone}. Possibly a new customer — operator must enroll.`,
    };
  }
  const balanceBefore = await readCustomerBalance(page, s.candidate.customer_phone);
  return { iwcsCustomer: customer, balanceBefore };
}

// ─── Node 7 — verifyName (exact match after normalization) ─────────────────
//
// Anti-requirement §4.6.3: never credit on name mismatch. Normalize
// both sides (trim, collapse whitespace, lowercase) then require
// strict equality. No fuzzy match, no Levenshtein.

function normalizeName(s: string): string {
  return s.trim().replace(/\s+/g, ' ').toLowerCase();
}

async function verifyNameNode(s: State): Promise<Partial<State>> {
  if (!s.iwcsCustomer) {
    return {
      outcome:    'failed',
      reasonCode: 'customer_not_found',
      reason:     'verifyName reached without an iwcsCustomer in state — programmer error',
    };
  }
  const emailName = normalizeName(s.candidate.customer_name);
  const iwcsName  = normalizeName(s.iwcsCustomer.name);
  if (emailName !== iwcsName) {
    return {
      outcome:    'failed',
      reasonCode: 'name_mismatch',
      reason:     `Name on IWCS record "${s.iwcsCustomer.name}" does not match name in email "${s.candidate.customer_name}". Refusing to credit — operator must verify identity.`,
    };
  }
  return {};
}

// ─── Node 8 — navigateToTopUp (THE canonical guardrail) ────────────────────
//
// Memo 20260318 182145:85-87 is the SOURCE of anti-requirement §4.6.1.
// Carlos's literal self-correction:
//   85: "I will go to manage payments."
//   86: "No, I'm sorry."
//   87: "I will go to adjust fans." (whisper: "Adjust Funds")
//
// After navigation, assert the current screen is "Adjust Funds" and
// nothing else. If we landed on Manage Payments, refuse hard.

async function navigateToTopUpNode(s: State): Promise<Partial<State>> {
  const page = s.iwcsPage ?? '';
  const navRes = await navigateAdjustFunds(page);
  if (!navRes.ok) {
    return {
      outcome:    'failed',
      reasonCode: 'wrong_screen',
      reason:     `Could not navigate to Adjust Funds: ${navRes.error}`,
    };
  }
  // Hard guardrail — read the actual screen title and assert.
  const title = await currentScreenTitle(page);
  if (title !== 'Adjust Funds') {
    return {
      outcome:    'failed',
      reasonCode: 'wrong_screen',
      reason:     `Expected screen "Adjust Funds" but got "${title}". Refusing to proceed — anti-requirement §4.6.1 (memo 20260318 182145:85-87).`,
    };
  }
  // Open the Top Up of credit account form.
  const formRes = await openTopUpForm(page);
  if (!formRes.ok) {
    return {
      outcome:    'failed',
      reasonCode: 'form_load_failed',
      reason:     `Top up of credit account form failed to open: ${formRes.error}`,
    };
  }
  return {};
}

// ─── Node 9 — submitTopUp (fill + click) ───────────────────────────────────
//
// Memo lines 90-99 enumerate the five fields. Format details TBD until
// first live run (whisper rendered "ATH-Móvil" as "actual movies" —
// dropdown literal will be confirmed by driver against the real DOM).

function prDateToday(): string {
  // YYYY-MM-DD in America/Puerto_Rico (UTC-4, no DST). IWCS-expected
  // format will be confirmed on first run; this returns ISO for now.
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Puerto_Rico',
    year: 'numeric', month: '2-digit', day: '2-digit',
  });
  return fmt.format(new Date());
}

function prTimeNow(): string {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Puerto_Rico',
    hour: 'numeric', minute: '2-digit', hour12: true,
  });
  return fmt.format(new Date());
}

async function submitTopUpNode(s: State): Promise<Partial<State>> {
  const page = s.iwcsPage ?? '';
  const fillRes = await fillTopUpForm(page, {
    amount:       s.candidate.amount_cents / 100,    // dollars
    source:       s.candidate.source,
    date:         prDateToday(),
    time:         prTimeNow(),
    operatorMemo: s.operatorMemo,
  });
  if (!fillRes.ok) {
    return {
      outcome:    'failed',
      reasonCode: 'form_load_failed',
      reason:     `Form fill failed: ${fillRes.error}`,
    };
  }
  const submitRes = await submitTopUp(page);
  if (!submitRes.ok) {
    return {
      outcome:    'failed',
      reasonCode: 'submit_failed',
      reason:     `Submit click did not register: ${submitRes.error}`,
    };
  }
  return {};
}

// ─── Node 10 — readLedgerRef ───────────────────────────────────────────────

async function readLedgerRefNode(s: State): Promise<Partial<State>> {
  const page = s.iwcsPage ?? '';
  const ref = await readLedgerRef(page);
  if (!ref) {
    return {
      outcome:    'failed',
      reasonCode: 'ledger_ref_missing',
      reason:     'Top-up submitted but no ledger reference number could be read back from IWCS. IWCS state is uncertain — operator must verify.',
    };
  }
  return { ledgerRef: ref };
}

// ─── Node 11 — verifyBalanceDelta (strict-zero, no auto-rollback) ──────────
//
// Architecture.md §3.F idempotency check + §1 strict-zero. Re-read
// balance, compare delta to amount within $0.005. If drift, write
// failed audit with operator alert. NO auto-rollback (IWCS has no
// un-top-up API).

async function verifyBalanceDeltaNode(s: State): Promise<Partial<State>> {
  const page = s.iwcsPage ?? '';
  const balanceAfter = await readCustomerBalance(page, s.candidate.customer_phone);
  const expected = s.candidate.amount_cents / 100;
  const before   = s.balanceBefore ?? 0;
  const observed = balanceAfter - before;
  const drift    = observed - expected;

  if (Math.abs(drift) > STRICT_ZERO_EPSILON) {
    return {
      balanceAfter,
      outcome:    'failed',
      reasonCode: 'balance_drift',
      reason:     `Post-submit balance delta $${observed.toFixed(2)} differs from requested amount $${expected.toFixed(2)} by $${drift.toFixed(2)}. IWCS has no un-top-up operation — the customer balance is now wrong and requires manual operator reconciliation. Ledger ref: ${s.ledgerRef ?? '(unknown)'}.`,
    };
  }

  // Strict-zero passes.
  return {
    balanceAfter,
    outcome:    'saved',
    reasonCode: 'saved',
    reason:     `IWCS credit of $${expected.toFixed(2)} confirmed (balance ${before.toFixed(2)} → ${balanceAfter.toFixed(2)}, delta $${observed.toFixed(2)}, ledger ${s.ledgerRef}).`,
  };
}

// ─── Node 12 — completeAudit (V1 reasonCode + V2 retry-and-escalate) ───────
//
// Mirrors the CAO 4cba771 pattern verbatim: 3 retries with backoff;
// on permanent failure, flip outcome to failed with
// reasonCode='audit_persist_failed' so the platform never lies about
// chain-of-custody.

async function completeAudit(s: State): Promise<Partial<State>> {
  if (s.auditEventId == null) return {};   // gate refused before audit opened
  const status:      'saved' | 'failed' = s.outcome === 'saved' ? 'saved' : 'failed';
  const reasonCode   = s.reasonCode ?? (status === 'saved' ? 'saved' : 'audit_persist_failed');
  const errorMessage = status === 'failed' ? (s.reason ?? null) : null;
  const payload = {
    customer_name_iwcs: s.iwcsCustomer?.name,
    ledgerRef:          s.ledgerRef,
    balanceBefore:      s.balanceBefore,
    balanceAfter:       s.balanceAfter,
    screenshotUri:      s.screenshotUri,
  };

  let lastErr: any = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await completeDepositAttempt(s.auditEventId, status, reasonCode, errorMessage, payload);
      return {};   // persisted; outcome unchanged
    } catch (err: any) {
      lastErr = err;
      console.error(`[winin-graph] audit persist attempt ${attempt}/3 failed: ${err?.message ?? err}`);
      if (attempt < 3) await new Promise(r => setTimeout(r, 200 * Math.pow(3, attempt - 1)));
    }
  }

  const wasSaved = status === 'saved';
  const baseMsg  = wasSaved
    ? `IWCS balance may already reflect the credit (graph reached saved state) but the audit event ${s.auditEventId} could not be persisted after 3 retries. DO NOT re-process this email — verify in IWCS directly and reconcile the audit manually.`
    : `Deposit failed (${reasonCode}) AND audit event ${s.auditEventId} could not be persisted after 3 retries.`;
  return {
    outcome:    'failed',
    reasonCode: 'audit_persist_failed',
    reason:     `${baseMsg} Last Mongo error: ${lastErr?.message ?? lastErr}`,
  };
}

// ─── Routers ───────────────────────────────────────────────────────────────

function continueOrAbort(next: string) {
  return (s: State) => (s.outcome === 'failed' ? 'complete_audit' : next);
}

// ─── Compile + run ─────────────────────────────────────────────────────────

let compiled: ReturnType<ReturnType<typeof buildGraph>['compile']> | null = null;

function buildGraph() {
  return new StateGraph(DepositState)
    .addNode('run_gate',              runGate)
    .addNode('record_audit_pending',  recordAuditPending)
    .addNode('connect_vpn',           vpnNode)
    .addNode('launch_citrix',         citrixNode)
    .addNode('launch_iwcs',           iwcsNode)
    .addNode('lookup_customer',       lookupCustomerNode)
    .addNode('verify_name',           verifyNameNode)
    .addNode('navigate_to_topup',     navigateToTopUpNode)
    .addNode('submit_topup',          submitTopUpNode)
    .addNode('read_ledger_ref',       readLedgerRefNode)
    .addNode('verify_balance_delta',  verifyBalanceDeltaNode)
    .addNode('complete_audit',        completeAudit)
    .addEdge(START, 'run_gate')
    .addConditionalEdges('run_gate',             continueOrAbort('record_audit_pending'), ['record_audit_pending', 'complete_audit'])
    .addConditionalEdges('record_audit_pending', continueOrAbort('connect_vpn'),          ['connect_vpn', 'complete_audit'])
    .addConditionalEdges('connect_vpn',          continueOrAbort('launch_citrix'),        ['launch_citrix', 'complete_audit'])
    .addConditionalEdges('launch_citrix',        continueOrAbort('launch_iwcs'),          ['launch_iwcs', 'complete_audit'])
    .addConditionalEdges('launch_iwcs',          continueOrAbort('lookup_customer'),      ['lookup_customer', 'complete_audit'])
    .addConditionalEdges('lookup_customer',      continueOrAbort('verify_name'),          ['verify_name', 'complete_audit'])
    .addConditionalEdges('verify_name',          continueOrAbort('navigate_to_topup'),    ['navigate_to_topup', 'complete_audit'])
    .addConditionalEdges('navigate_to_topup',    continueOrAbort('submit_topup'),         ['submit_topup', 'complete_audit'])
    .addConditionalEdges('submit_topup',         continueOrAbort('read_ledger_ref'),      ['read_ledger_ref', 'complete_audit'])
    .addConditionalEdges('read_ledger_ref',      continueOrAbort('verify_balance_delta'), ['verify_balance_delta', 'complete_audit'])
    .addEdge('verify_balance_delta', 'complete_audit')
    .addEdge('complete_audit',       END);
}

export async function runWininDepositGraph(input: DepositGraphInput): Promise<DepositGraphResult> {
  if (!compiled) compiled = buildGraph().compile();

  const initial: State = {
    candidate:      input.candidate,
    operatorMemo:   input.operatorMemo,
    user:           input.user,
    auditEventId:   null,
    citrixSession:  null,
    iwcsPage:       null,
    iwcsCustomer:   null,
    balanceBefore:  null,
    balanceAfter:   null,
    ledgerRef:      null,
    screenshotUri:  null,
    outcome:        null,
    reasonCode:     null,
    reason:         null,
  };

  const final = await compiled.invoke(initial);

  const outcome: 'saved' | 'failed' | 'quarantined' =
    final.outcome === 'saved'        ? 'saved' :
    final.outcome === 'quarantined'  ? 'quarantined' :
                                       'failed';

  return {
    outcome,
    reasonCode:     final.reasonCode ?? (outcome === 'saved' ? 'saved' : 'audit_persist_failed'),
    reason:         final.reason     ?? (outcome === 'saved' ? 'committed' : 'unknown failure'),
    auditEventId:   final.auditEventId  ?? undefined,
    ledgerRef:      final.ledgerRef     ?? undefined,
    balanceBefore:  final.balanceBefore ?? undefined,
    balanceAfter:   final.balanceAfter  ?? undefined,
    screenshotUri:  final.screenshotUri ?? undefined,
  };
}
