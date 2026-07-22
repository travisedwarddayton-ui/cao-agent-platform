// Idempotency gate tests — component D.
//
// The (source, transaction_ref) dedup key is the only thing standing
// between us and a double-credit if a payment provider resends an
// email. These tests pin the contract.

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/winin/audit_store.js', () => ({
  getDepositHistory: vi.fn(),
}));

import { checkIdempotency, computeIdempotencyKey, isIdempotencyKey, athPaymentRef } from '../src/winin/idempotency.js';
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

// ─── computeIdempotencyKey — cross-system ledger anchor ────────────────────
//
// These tests pin the contract that the key is (a) deterministic from
// the identity tuple, (b) survives email resends, (c) format-stable so
// reconcile-cron substring-matches reliably, and (d) collision-free
// across the dimensions a real payment can vary on.

describe('computeIdempotencyKey', () => {
  const baseInput = {
    source:          'ATH-Móvil' as const,
    transaction_ref: 'ATH-TX-ABC123',
    amount_cents:    400,
    customer_phone:  '939-555-1234',
    received_at:     new Date('2026-05-14T08:31:00Z'),
  };

  it('produces the WININ-yyyymmdd-h12 format', () => {
    const k = computeIdempotencyKey(baseInput);
    expect(k).toMatch(/^WININ-\d{8}-[0-9a-f]{12}$/);
    expect(k.startsWith('WININ-20260514-')).toBe(true);
    expect(isIdempotencyKey(k)).toBe(true);
  });

  it('is deterministic — same input always produces same key', () => {
    expect(computeIdempotencyKey(baseInput)).toBe(computeIdempotencyKey(baseInput));
  });

  // The whole point: ATH-Móvil resends the same transaction email a day
  // later, OR our system reprocesses it after a crash. The key must
  // stay identical so the unique partial index blocks the duplicate.
  it('survives resends — date-prefix tracks first-received, hash is date-independent', () => {
    const day1 = computeIdempotencyKey(baseInput);
    const day2Resend = computeIdempotencyKey({
      ...baseInput,
      received_at: new Date('2026-05-15T08:31:00Z'),   // resent the next day
    });
    // The dates differ — that's the human-readable prefix doing its job.
    expect(day1.startsWith('WININ-20260514-')).toBe(true);
    expect(day2Resend.startsWith('WININ-20260515-')).toBe(true);
    // But the HASH portion is identical — same payment, same key.
    expect(day1.slice(-12)).toBe(day2Resend.slice(-12));
  });

  it('changes when source differs (Cash App vs ATH-Móvil — same ref does not collide)', () => {
    const ath = computeIdempotencyKey(baseInput);
    const cash = computeIdempotencyKey({ ...baseInput, source: 'Cash App' });
    expect(ath).not.toBe(cash);
    expect(ath.slice(-12)).not.toBe(cash.slice(-12));
  });

  it('changes when transaction_ref differs', () => {
    expect(computeIdempotencyKey(baseInput).slice(-12))
      .not.toBe(computeIdempotencyKey({ ...baseInput, transaction_ref: 'ATH-TX-DIFFERENT' }).slice(-12));
  });

  it('changes when amount differs (catches re-send with wrong amount)', () => {
    expect(computeIdempotencyKey(baseInput).slice(-12))
      .not.toBe(computeIdempotencyKey({ ...baseInput, amount_cents: 500 }).slice(-12));
  });

  it('changes when customer_phone differs (catches phone typo in re-send)', () => {
    expect(computeIdempotencyKey(baseInput).slice(-12))
      .not.toBe(computeIdempotencyKey({ ...baseInput, customer_phone: '787-555-9999' }).slice(-12));
  });

  it('uses UTC for the date prefix (cross-timezone determinism)', () => {
    // Same instant, formatted in two ways. Both must produce the same key.
    const a = computeIdempotencyKey({ ...baseInput, received_at: new Date('2026-05-14T23:59:00Z') });
    const b = computeIdempotencyKey({ ...baseInput, received_at: new Date('2026-05-15T00:01:00Z') });
    // a is May 14 UTC, b is May 15 UTC — the date prefix must reflect that.
    expect(a.startsWith('WININ-20260514-')).toBe(true);
    expect(b.startsWith('WININ-20260515-')).toBe(true);
    // Same hash though — identity tuple unchanged.
    expect(a.slice(-12)).toBe(b.slice(-12));
  });

  it('isIdempotencyKey rejects malformed strings', () => {
    expect(isIdempotencyKey('not-a-key')).toBe(false);
    expect(isIdempotencyKey('WININ-20260514')).toBe(false);                  // missing hash
    expect(isIdempotencyKey('WININ-20260514-ZZZZ12345678')).toBe(false);     // non-hex
    expect(isIdempotencyKey('WININ-20260514-abcdef1234567')).toBe(false);    // too long
    expect(isIdempotencyKey('WININ-2026-0514-abcdef123456')).toBe(false);    // wrong date format
    expect(isIdempotencyKey('WININ-20260514-abcdef123456')).toBe(true);      // canonical
  });
});

// ─── formatNoteWithIdempotencyKey / extractIdempotencyKey ───────────────────
//
// These are the bridge between the TS ledger and IWCS-side reality:
// what we typed (formatNote) vs what we read back (extract). Both have
// to be robust against the messy real-world inputs Carlos might
// produce — extra spaces, manual annotations, etc.

import {
  formatNoteWithIdempotencyKey,
  extractIdempotencyKey,
} from '../src/winin/idempotency.js';

describe('formatNoteWithIdempotencyKey', () => {
  const key = 'WININ-20260514-abcdef123456';

  it('appends the tag to a reason note with a single space separator', () => {
    expect(formatNoteWithIdempotencyKey('ATH Movil 4/22/2026 821am', key))
      .toBe('ATH Movil 4/22/2026 821am [WININ-20260514-abcdef123456]');
  });

  it('handles a null reason note (tag only)', () => {
    expect(formatNoteWithIdempotencyKey(null, key))
      .toBe('[WININ-20260514-abcdef123456]');
  });

  it('handles an empty reason note (tag only, no leading space)', () => {
    expect(formatNoteWithIdempotencyKey('', key))
      .toBe('[WININ-20260514-abcdef123456]');
    expect(formatNoteWithIdempotencyKey('   ', key))
      .toBe('[WININ-20260514-abcdef123456]');
  });

  it('is idempotent — calling twice does not double-append', () => {
    const once  = formatNoteWithIdempotencyKey('reason', key);
    const twice = formatNoteWithIdempotencyKey(once, key);
    expect(twice).toBe(once);
  });

  it('does NOT double-append even if the tag is in the middle of an existing note', () => {
    const annotated = `prefix [${key}] suffix`;
    expect(formatNoteWithIdempotencyKey(annotated, key)).toBe(annotated);
  });
});

describe('extractIdempotencyKey', () => {
  it('extracts a key from the end of a note', () => {
    expect(extractIdempotencyKey('reason text [WININ-20260514-abcdef123456]'))
      .toBe('WININ-20260514-abcdef123456');
  });

  it('extracts a key from a bare-tag note', () => {
    expect(extractIdempotencyKey('[WININ-20260514-abcdef123456]'))
      .toBe('WININ-20260514-abcdef123456');
  });

  it('extracts even without surrounding brackets (defensive)', () => {
    expect(extractIdempotencyKey('something WININ-20260514-abcdef123456 something else'))
      .toBe('WININ-20260514-abcdef123456');
  });

  it('returns null for notes without a key', () => {
    expect(extractIdempotencyKey('just a regular note')).toBeNull();
    expect(extractIdempotencyKey('')).toBeNull();
    expect(extractIdempotencyKey('[NOT-A-KEY-FORMAT]')).toBeNull();
  });

  it('roundtrips with formatNoteWithIdempotencyKey', () => {
    const key = 'WININ-20260514-abcdef123456';
    const composed = formatNoteWithIdempotencyKey('canonical reason', key);
    expect(extractIdempotencyKey(composed)).toBe(key);
  });
});

describe('athPaymentRef — resend-stable payment identity (keystone G3 building block)', () => {
  const ath = (over: Partial<Parameters<typeof athPaymentRef>[0]> = {}) =>
    athPaymentRef({ source: 'ATH-Móvil', customer_phone: '939-555-1234', amount_cents: 2312, athTimestamp: '2026-07-22T15:36:34.000Z', ...over });

  it('is IDENTICAL for two resends of one payment (the double-credit fix)', () => {
    // Same payment, two Gmail ids — the ref must not depend on the message-id.
    expect(ath()).toBe(ath());
    expect(ath()).toBe('ATH-9395551234-2312-2026-07-22T15:36:34.000Z');
  });

  it('DIFFERS when the payment instant differs (two real payments, same amount)', () => {
    expect(ath({ athTimestamp: '2026-07-22T15:36:34.000Z' }))
      .not.toBe(ath({ athTimestamp: '2026-07-22T18:02:10.000Z' }));
  });

  it('DIFFERS on amount and on phone (no cross-payment / cross-customer collision)', () => {
    expect(ath({ amount_cents: 2312 })).not.toBe(ath({ amount_cents: 2028 }));
    expect(ath({ customer_phone: '939-555-1234' })).not.toBe(ath({ customer_phone: '787-450-3261' }));
  });

  it('normalizes phone formatting so a reformatted resend still matches', () => {
    expect(ath({ customer_phone: '(939) 555-1234' })).toBe(ath({ customer_phone: '939-555-1234' }));
  });

  it('returns null without a Fecha (falls back to the per-email ref)', () => {
    expect(ath({ athTimestamp: undefined })).toBeNull();
  });

  it('returns null for non-ATH sources (Cash App must not borrow ATH identity)', () => {
    expect(ath({ source: 'Cash App', athTimestamp: '2026-07-22T15:36:34.000Z' })).toBeNull();
  });
});
