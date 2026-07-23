// Prod-readiness scenarios — full graph against the REAL CitrixSidecarDriver.
//
// These tests stand between the unit tests (which mock the free-function
// driver exports) and a real Citrix session (which requires creds + a real
// IWCS sandbox). The CitrixSidecarDriver code is exercised verbatim —
// snake_case ↔ camelCase wire transforms, bearer-token header, response
// normalization, transport-error mapping. The ONLY mocked layer is the
// literal HTTP fetch.
//
// Five scenarios prove the pipeline ships to production correctly:
//
//   1. Happy path:        full deposit → saved, audit chain coherent
//   2. Compliance refusal: bot stops at verify_customer, no IWCS touched
//   3. Name mismatch:     bot stops at verify_customer, no IWCS touched
//   4. Balance drift:     IWCS posted but TS strict-zero refuses
//   5. Pattern B no-retry: sidecar /deposit throws, exactly ONE call

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock } from 'vitest';
import { CitrixSidecarDriver } from '../src/winin/iwcs-driver-citrix.js';

// ─── The injected driver — re-built per test with a tuned fake fetch ──────

let testDriver: CitrixSidecarDriver;

// vi.mock the free-function exports the graph uses, delegating to testDriver.
// The graph calls these by name; we route them to the production driver code
// with our fake-fetch under it. Every transform / header / path the driver
// produces is exercised.
vi.mock('../src/winin/iwcs-driver.js', () => ({
  healthz:        () => testDriver.healthz(),
  verifyCustomer: (phone: string) => testDriver.verifyCustomer(phone),
  executeDeposit: (args: any)     => testDriver.executeDeposit(args),
  issueVoucher:   (args: any)     => testDriver.issueVoucher(args),
  roleCheck:      (phone: string) => testDriver.roleCheck(phone),
  // The pre-write duplicate check (checkAlreadyDoneManually) is not the
  // subject of these deposit-contract scenarios — stub its two read paths to
  // "no prior / not implemented" so the graph passes through to the deposit
  // leg each scenario actually exercises. Dedup consumption has its own
  // dedicated coverage in winin-deposit-graph.test.ts. Plain functions (not
  // vi.fn) so the per-scenario resetAllMocks doesn't wipe them.
  findDeposit:                async () => ({
    idempotencyKey: '', status: 'absent', ledgerRef: null, amount: null,
    endpointImplemented: false, error: 'not exercised in prod-readiness',
  }),
  // Look-before-insert (2026-07-23): default the live sync to "not implemented"
  // so these scenarios pass straight through to the deposit leg they exercise.
  // Dedup semantics have dedicated coverage in winin-deposit-graph.test.ts.
  syncCustomerLedger: async () => ({
    endpointImplemented: false, phone: '', rows: null, pages: null,
    error: 'not exercised in prod-readiness',
  }),
  checkLedgerDuplicate: async () => ({
    endpointImplemented: false, duplicate: false, by: null, matches: [], error: null,
  }),
  isStorefrontAuthFailedSignature: (err: any) =>
    /Incorrect user name or password/.test(String(err?.message ?? err)),
}));

vi.mock('../src/winin/audit_store.js', () => ({
  recordDepositAttempt:       vi.fn(),
  claimDepositAttempt:        vi.fn(),
  completeDepositAttempt:     vi.fn(),
  acquireCustomerLock:        vi.fn(),
  acquireOrConfirmOwnership:  vi.fn(),
  releaseCustomerLock:        vi.fn(),
  // Phase B: recoverOpenAttempts queries this before recordAuditPending.
  // Default to "no prior row" so existing scenarios keep their happy
  // paths. Recovery-specific tests below override per-test.
  findEventByIdempotencyKey:  vi.fn(),
}));

vi.mock('../src/winin/store.js', () => ({
  recordExecution: vi.fn(),
}));

vi.mock('../src/winin/customer-store.js', () => ({
  getCustomerByTransactionId: vi.fn(),
  pluckTransaction: (customer: any, txId: string) =>
    customer?.transactions?.find((t: any) => t._id === txId) ?? null,
  // recordAuditPending mirrors idempotencyKey onto the embedded transaction;
  // mocked here so the prod-readiness suite stays clean.
  updateTransactionFields: vi.fn().mockResolvedValue(null),
}));

import { runWininDepositGraph } from '../src/winin/deposit-graph.js';
import {
  recordDepositAttempt,
  claimDepositAttempt,
  completeDepositAttempt,
  acquireOrConfirmOwnership,
  releaseCustomerLock,
  findEventByIdempotencyKey,
} from '../src/winin/audit_store.js';
import { recordExecution } from '../src/winin/store.js';
import { getCustomerByTransactionId } from '../src/winin/customer-store.js';
import type { DepositCandidate } from '../src/winin/types.js';

// ─── Fixtures ─────────────────────────────────────────────────────────────

const candidate: DepositCandidate = {
  customer_name:    'franklin corniel mejia',
  customer_phone:   '7873886253',
  customer_email:   'info@notifications.evertecinc.com',
  source:           'ATH-Móvil',
  amount_cents:     2300,                              // $23.00 — real pending row from prod
  transaction_ref:  '196c65b1b802a12a',
  raw_email_id:     '196c65b1b802a12a',
};

const user = { userId: 'u-carlos', name: 'Carlos D.', email: 'carlos@winpr.example' };
const memo = 'bot-approved-1';
const reasonNote = 'ATH Movil 5/12/2025 5:16 PM Devo';

/** A simple fake fetch that returns a per-path scripted response. */
function makeFetch(scripts: Record<string, { status?: number; body: unknown } | (() => never)>) {
  return vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const script = scripts[path];
    if (!script) throw new Error(`fake fetch: no scripted response for ${path}`);
    if (typeof script === 'function') return (script as () => never)();
    return {
      ok: (script.status ?? 200) < 400,
      status: script.status ?? 200,
      text: async () => JSON.stringify(script.body),
    } as Response;
  });
}

const HEALTHZ_OK = {
  body: {
    ok:                true,
    session_state:     'warm',
    uptime_seconds:    120,
    execute_enabled:   true,
    store_path:        '/Citrix/PR-STWeb',
    operator_nickname: 'bot-approved-1',
  },
};

const CLEAN_WALLET = {
  body: {
    phone:              '7873886253',
    customer:           'franklin corniel mejia',
    balance:            0,
    account_status:     'Open',
    can_log_on:         true,
    excluded_areas:     '',
    suspension:         '',
    failed_clawbacks:   '0/0',
    verification_state: 'Done manually',
    language:           'USA English',
    compliance_block:   null,
  },
};

beforeEach(() => {
  vi.resetAllMocks();
  delete process.env.WININ_MAX_DEPOSIT_CENTS;
  delete process.env.WININ_STRICT_ZERO_EPSILON;
  process.env.WININ_RETRY_MONGO_BACKOFF_MS   = '0';
  process.env.WININ_RETRY_NETWORK_BACKOFF_MS = '0';
  process.env.WININ_RETRY_IWCS_BACKOFF_MS    = '0';

  (recordDepositAttempt as Mock).mockResolvedValue('audit-id-prod-1');
  (claimDepositAttempt as Mock).mockResolvedValue({ claimed: true, id: 'audit-id-prod-1' });
  (completeDepositAttempt as Mock).mockResolvedValue(undefined);
  (acquireOrConfirmOwnership as Mock).mockResolvedValue('acquired');
  (releaseCustomerLock as Mock).mockResolvedValue(undefined);
  // Phase B default: no prior ledger row → recoverOpenAttempts passes
  // through to the normal flow. Recovery scenarios override per-test.
  (findEventByIdempotencyKey as Mock).mockResolvedValue(null);

  // Dynamic customer-store mock — re-read mirrors recordExecution writes.
  let lastWrite: { id: string; result: any; actor: string } | null = null;
  (recordExecution as Mock).mockImplementation(async (id: string, result: any, actor: string) => {
    lastWrite = { id, result, actor };
    return { _id: id, status: result.error ? 'failed' : 'executed' };
  });
  (getCustomerByTransactionId as Mock).mockImplementation(async (txId: string) => {
    if (!lastWrite || lastWrite.id !== txId) return { _id: 'cust-x', transactions: [] };
    const w = lastWrite;
    const status = w.result.error ? 'failed' : 'executed';
    return {
      _id: 'cust-prod-1',
      transactions: [{
        _id: txId, status,
        execution: {
          txId: w.result.txId, balanceBefore: w.result.balanceBefore,
          balanceAfter: w.result.balanceAfter,
          voucherApplied: null, executedAt: new Date(),
          evidenceScreenshot: null, error: w.result.error ?? null,
        },
        audit: [{
          at: new Date(), by: w.actor, fromStatus: 'approved', toStatus: status,
          reasonCode: status === 'failed' ? 'iwcs_execution_failed' : 'iwcs_execution_saved',
          ledgerRef: w.result.txId,
        }],
      }],
    };
  });
});

afterEach(() => {
  vi.resetAllMocks();
});

const runGraph = () => runWininDepositGraph({
  candidate, operatorMemo: memo, user, reasonNote,
});

// ═══════════════════════════════════════════════════════════════════════════
// Scenario 1 — Happy path
// ═══════════════════════════════════════════════════════════════════════════

describe('Scenario 1 — happy path (full sidecar contract)', () => {
  beforeEach(() => {
    const fetchImpl = makeFetch({
      '/healthz': HEALTHZ_OK,
      '/verify':  CLEAN_WALLET,
      '/deposit': { body: {
        phone:           '7873886253',
        amount:          23.0,
        balance_before:  0.0,
        balance_after:   23.0,
        ledger_ref:      'LEDGER-PROD-001',
        evidence_path:   '/var/lib/winin-worker/screenshots/exec_196c65b1b802a12a.png',
        error:           null,
      }},
    });
    testDriver = new CitrixSidecarDriver({
      baseUrl: 'http://10.128.0.2:8080', token: 'test-token', fetchImpl,
    });
  });

  it('reaches saved with correct ledger ref + balance delta', async () => {
    const r = await runGraph();
    expect(r.outcome).toBe('saved');
    expect(r.reasonCode).toBe('saved');
    expect(r.ledgerRef).toBe('LEDGER-PROD-001');
    expect(r.balanceBefore).toBe(0);
    expect(r.balanceAfter).toBe(23);
  });

  it('writes the executed customer-profile row exactly once', async () => {
    await runGraph();
    expect(recordExecution).toHaveBeenCalledTimes(1);
    expect(recordExecution).toHaveBeenCalledWith(
      'winin-196c65b1b802a12a',
      expect.objectContaining({
        txId:          'LEDGER-PROD-001',
        balanceBefore: 0,
        balanceAfter:  23,
        error:         null,
      }),
      expect.stringMatching(/^graph:/),
    );
  });

  it('closes the audit row saved/saved + releases the customer lock', async () => {
    await runGraph();
    expect(completeDepositAttempt).toHaveBeenCalledWith(
      'audit-id-prod-1', 'saved', 'saved', null,
      expect.objectContaining({ ledgerRef: 'LEDGER-PROD-001' }),
    );
    expect(releaseCustomerLock).toHaveBeenCalledWith('7873886253', expect.any(String));
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Scenario 2 — Compliance refusal
// ═══════════════════════════════════════════════════════════════════════════

describe('Scenario 2 — compliance refusal (G-6)', () => {
  beforeEach(() => {
    const fetchImpl = makeFetch({
      '/healthz': HEALTHZ_OK,
      '/verify':  { body: {
        ...CLEAN_WALLET.body,
        account_status:   'Closed',
        compliance_block: "compliance: account_status is 'Closed' (must be Open) — refusing",
      }},
      // Critical: NO /deposit script. If the graph tries to call /deposit,
      // makeFetch throws "no scripted response" — proving the bot did NOT
      // attempt to credit a compliance-blocked customer.
    });
    testDriver = new CitrixSidecarDriver({
      baseUrl: 'http://10.128.0.2:8080', token: 'test-token', fetchImpl,
    });
  });

  it('refuses with compliance_refused before any IWCS write', async () => {
    const r = await runGraph();
    expect(r.outcome).toBe('failed');
    expect(r.reasonCode).toBe('compliance_refused');
    expect(r.reason).toContain('Closed');
  });

  it('never calls recordExecution (customer-store untouched on refusal)', async () => {
    await runGraph();
    expect(recordExecution).not.toHaveBeenCalled();
  });

  it('writes the failed audit row with the compliance reason', async () => {
    await runGraph();
    expect(completeDepositAttempt).toHaveBeenCalledWith(
      'audit-id-prod-1', 'failed', 'compliance_refused',
      expect.stringContaining('Closed'),
      expect.any(Object),
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Scenario 3 — Name mismatch
// ═══════════════════════════════════════════════════════════════════════════

describe('Scenario 3 — name mismatch (anti-requirement §4.6.3)', () => {
  beforeEach(() => {
    const fetchImpl = makeFetch({
      '/healthz': HEALTHZ_OK,
      // Phone enrolled in IWCS as a DIFFERENT person — shared-phone /
      // family-account scenario. The bot must refuse rather than auto-
      // credit the wrong customer.
      '/verify':  { body: { ...CLEAN_WALLET.body, customer: 'Maria Garcia' }},
      // No /deposit script — bot must not call it.
    });
    testDriver = new CitrixSidecarDriver({
      baseUrl: 'http://10.128.0.2:8080', token: 'test-token', fetchImpl,
    });
  });

  it('refuses with name_mismatch', async () => {
    const r = await runGraph();
    expect(r.outcome).toBe('failed');
    expect(r.reasonCode).toBe('name_mismatch');
    expect(r.reason).toContain('Maria Garcia');
    expect(r.reason).toContain('franklin corniel mejia');
  });

  it('does not touch IWCS', async () => {
    await runGraph();
    expect(recordExecution).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Scenario 4 — Balance drift (strict-zero, no auto-rollback)
// ═══════════════════════════════════════════════════════════════════════════

describe('Scenario 4 — balance drift (strict-zero ε=$0.005)', () => {
  beforeEach(() => {
    const fetchImpl = makeFetch({
      '/healthz': HEALTHZ_OK,
      '/verify':  CLEAN_WALLET,
      // IWCS credited the wrong amount — email said $23, wallet moved by
      // $30. The Python sidecar's internal strict-zero against the asked
      // amount would normally catch this — but suppose it slipped through
      // (operator override accepted at the sidecar). The TS layer's
      // strict-zero against the EMAIL amount catches it here.
      '/deposit': { body: {
        phone:           '7873886253',
        amount:          23.0,
        balance_before:  0.0,
        balance_after:   30.0,      // ← $7 over
        ledger_ref:      'LEDGER-PROD-DRIFT',
        evidence_path:   null,
        error:           null,      // sidecar thinks it's fine
      }},
    });
    testDriver = new CitrixSidecarDriver({
      baseUrl: 'http://10.128.0.2:8080', token: 'test-token', fetchImpl,
    });
  });

  it('refuses with balance_drift; IWCS state is recorded as-is', async () => {
    const r = await runGraph();
    expect(r.outcome).toBe('failed');
    expect(r.reasonCode).toBe('balance_drift');
    expect(r.reason).toContain('email-stated amount');
    // The ledger ref + balances are persisted in the audit row even on
    // drift — forensics need to know what IWCS thinks happened.
    expect(r.ledgerRef).toBe('LEDGER-PROD-DRIFT');
    expect(r.balanceAfter).toBe(30);
  });

  it('does not attempt auto-rollback (IWCS has no un-top-up)', async () => {
    await runGraph();
    // Only one /deposit call — graph never retries a successful-but-wrong
    // write. Reconciliation is a human operation.
    expect(recordExecution).toHaveBeenCalledTimes(0);  // failed before audit-write
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Scenario 5 — Pattern B: /deposit throws → NEVER retry
// ═══════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════
// Scenario 6 — Preflight gate prevents stuck-approved rows (2026-05-14 fix)
// ═══════════════════════════════════════════════════════════════════════════

describe('Scenario 6 — preflight gate (avoids stuck-approved rows)', () => {
  beforeEach(() => {
    // No sidecar scripts — the test asserts the gate refuses BEFORE
    // any sidecar call. If the graph reaches /verify, the fake fetch
    // throws "no scripted response" and the test fails loudly.
    const fetchImpl = makeFetch({
      '/healthz': HEALTHZ_OK,   // healthz can be called; not the gate itself
    });
    testDriver = new CitrixSidecarDriver({
      baseUrl: 'http://10.128.0.2:8080', token: 'test-token', fetchImpl,
    });
  });

  it('refuses with operator_memo_unset when WININ_OPERATOR_MEMO is empty', async () => {
    const result = await runWininDepositGraph({
      candidate, operatorMemo: '', user, reasonNote,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('operator_memo_unset');
    // Critical: graph never reached citrix_connect → /verify was never called →
    // customer-store was never asked to flip.
    expect(recordExecution).not.toHaveBeenCalled();
  });

  it('refuses when memo equals Carlos\'s personal nickname', async () => {
    const result = await runWininDepositGraph({
      candidate, operatorMemo: 'deal approved', user, reasonNote,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('operator_memo_unset');
    expect(result.reason).toContain('Carlos');
  });

  it('refuses on amount_over_cap during staged rollout', async () => {
    process.env.WININ_MAX_DEPOSIT_CENTS = '1000';   // $10 cap
    // candidate is $23 — over the cap
    const result = await runGraph();
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('amount_over_cap');
    expect(recordExecution).not.toHaveBeenCalled();
    delete process.env.WININ_MAX_DEPOSIT_CENTS;
  });
});

describe('Scenario 5 — Pattern B no-retry on execute failure', () => {
  let depositCallCount = 0;

  beforeEach(() => {
    depositCallCount = 0;
    const fetchImpl = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path === '/healthz') {
        return {
          ok: true, status: 200,
          text: async () => JSON.stringify(HEALTHZ_OK.body),
        } as Response;
      }
      if (path === '/verify') {
        return {
          ok: true, status: 200,
          text: async () => JSON.stringify(CLEAN_WALLET.body),
        } as Response;
      }
      if (path === '/deposit') {
        depositCallCount += 1;
        throw new Error('ECONNRESET: connection lost mid-vision-agent-step');
      }
      throw new Error(`unhandled ${path}`);
    });
    testDriver = new CitrixSidecarDriver({
      baseUrl: 'http://10.128.0.2:8080', token: 'test-token', fetchImpl,
    });
  });

  it('fails with iwcs_execute_failed when /deposit transport throws', async () => {
    const r = await runGraph();
    expect(r.outcome).toBe('failed');
    expect(r.reasonCode).toBe('iwcs_execute_failed');
    expect(r.reason).toContain('DO NOT retry');
  });

  it('CALLS /deposit EXACTLY ONCE — Pattern B (would double-credit on retry)', async () => {
    await runGraph();
    expect(depositCallCount).toBe(1);
  });

  it('writes the failed audit row with the ambiguity message', async () => {
    await runGraph();
    expect(completeDepositAttempt).toHaveBeenCalledWith(
      'audit-id-prod-1', 'failed', 'iwcs_execute_failed',
      expect.stringContaining('DO NOT retry'),
      expect.any(Object),
    );
  });
});
