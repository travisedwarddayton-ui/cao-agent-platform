// Idempotency gate tests — component D.
//
// The (source, transaction_ref) dedup key is the only thing standing
// between us and a double-credit if a payment provider resends an
// email. These tests pin the contract.

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/winin/audit_store.js', () => ({
  getDepositHistory: vi.fn(),
}));

import { checkIdempotency } from '../src/winin/idempotency.js';
import { getDepositHistory } from '../src/winin/audit_store.js';
import type { DepositCandidate, WininDepositEventDoc } from '../src/winin/types.js';

const baseCandidate: DepositCandidate = {
  customer_name:    'Jose Rodriguez',
  customer_phone:   '939-555-1234',
  customer_email:   'jose@example.com',
  source:           'ATH-Móvil',
  amount_cents:     400,
  transaction_ref:  'ATH-TX-ABC123',
  raw_email_id:     'msg-test-1',
};

function priorEvent(overrides: Partial<WininDepositEventDoc> = {}): WininDepositEventDoc {
  return {
    _id: 'audit-1',
    startedAt: new Date('2026-05-10T12:00:00Z'),
    completedAt: new Date('2026-05-10T12:00:30Z'),
    transaction_ref: 'ATH-TX-ABC123',
    source: 'ATH-Móvil',
    raw_email_id: 'msg-test-1',
    customer_phone: '939-555-1234',
    customer_name_email: 'Jose Rodriguez',
    customer_name_iwcs: 'Jose Rodriguez',
    amount_cents: 400,
    approvedBy: 'bot-1',
    approvedByName: 'Winin Bot',
    approvedByEmail: 'bot@winpr.example',
    operatorMemo: 'bot-approved-1',
    status: 'saved',
    reasonCode: 'saved',
    errorMessage: null,
    ledgerRef: 'LEDGER-XYZ-789',
    balanceBefore: 0,
    balanceAfter: 4,
    screenshotUri: null,
    attemptNumber: 1,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('checkIdempotency', () => {
  it('forwards new candidates that have no prior history', async () => {
    (getDepositHistory as any).mockResolvedValue([]);
    const r = await checkIdempotency(baseCandidate);
    expect(r.forward).toBe(true);
    expect(r.priorEvent).toBeNull();
  });

  // Critical: a payment provider re-sending the same email must NOT
  // result in a second IWCS credit. This is THE reason the dedup key
  // is (source, transaction_ref), not message_id (architecture.md §3.D).
  it('blocks a duplicate based on (source, transaction_ref) — even if message_id differs', async () => {
    (getDepositHistory as any).mockResolvedValue([priorEvent()]);
    const r = await checkIdempotency({
      ...baseCandidate,
      raw_email_id: 'msg-test-1-RESEND',   // different message_id
    });
    expect(r.forward).toBe(false);
    expect(r.priorEvent).not.toBeNull();
    expect(r.priorEvent?.ledgerRef).toBe('LEDGER-XYZ-789');
    expect(r.reason).toContain('already processed');
  });

  it('passes through a different transaction_ref even for the same customer', async () => {
    (getDepositHistory as any).mockResolvedValue([]);   // different ref → empty history
    const r = await checkIdempotency({ ...baseCandidate, transaction_ref: 'ATH-TX-DIFFERENT' });
    expect(r.forward).toBe(true);
  });

  it('passes through the same transaction_ref from a DIFFERENT source (Cash App ≠ ATH-Móvil)', async () => {
    // getDepositHistory is keyed on (source, transaction_ref), so a
    // collision across sources should appear as no history for the
    // (Cash App, X) pair even if (ATH-Móvil, X) exists.
    (getDepositHistory as any).mockResolvedValue([]);
    const r = await checkIdempotency({ ...baseCandidate, source: 'Cash App' });
    expect(r.forward).toBe(true);
    // Verify the lookup was scoped to the (Cash App, ref) pair.
    expect(getDepositHistory).toHaveBeenCalledWith('Cash App', 'ATH-TX-ABC123');
  });

  // Edge case: a prior attempt that's still 'pending' (graph crashed
  // mid-flight). We should NOT re-process, because IWCS state is
  // uncertain — that's an operator-console problem, not a "retry me"
  // problem. findStuckPending in audit_store.ts surfaces it.
  it('blocks even if the only prior attempt is still pending (graph may have crashed)', async () => {
    (getDepositHistory as any).mockResolvedValue([
      priorEvent({ status: 'pending', completedAt: null, ledgerRef: null }),
    ]);
    const r = await checkIdempotency(baseCandidate);
    expect(r.forward).toBe(false);
    expect(r.priorEvent?.status).toBe('pending');
  });

  // Multiple prior attempts (e.g., a failed retry then a successful
  // one) — return the latest as the canonical outcome.
  it('returns the latest prior event when there are multiple attempts', async () => {
    const oldFail = priorEvent({
      _id: 'audit-old',
      startedAt: new Date('2026-05-10T12:00:00Z'),
      status: 'failed',
      reasonCode: 'vpn_failed',
      attemptNumber: 1,
    });
    const newSave = priorEvent({
      _id: 'audit-new',
      startedAt: new Date('2026-05-10T12:05:00Z'),
      status: 'saved',
      ledgerRef: 'LEDGER-RETRY-WIN',
      attemptNumber: 2,
    });
    (getDepositHistory as any).mockResolvedValue([oldFail, newSave]);
    const r = await checkIdempotency(baseCandidate);
    expect(r.forward).toBe(false);
    expect(r.priorEvent?._id).toBe('audit-new');
    expect(r.priorEvent?.ledgerRef).toBe('LEDGER-RETRY-WIN');
  });
});
