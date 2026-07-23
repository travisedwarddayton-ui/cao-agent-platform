// approve-and-execute — the bridge from WininDepositDoc to DepositCandidate.
//
// Server route tests would require spinning up Express + Mongo; we test
// the pure mapping + graph-invocation in isolation so the route handler
// itself is reduced to one-liners that delegate to functions whose
// contracts these tests pin down.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';

vi.mock('../src/winin/deposit-graph.js', () => ({
  runWininDepositGraph: vi.fn(),
}));

import {
  mapDocToCandidate,
  buildGraphInput,
  runDepositGraphForProposal,
  preflightCheck,
  DepositMappingError,
} from '../src/winin/approve-and-execute.js';
import { runWininDepositGraph } from '../src/winin/deposit-graph.js';
import type { WininDepositDoc } from '../src/winin/store.js';

// ─── Fixtures ──────────────────────────────────────────────────────────────

/** Canonical doc the parser would produce for an ATH-Móvil deposit
 *  email — the typed source enum is recovered by the source-router
 *  re-running on emailFrom (the only stable source identifier on the
 *  stored doc). */
const validDoc: WininDepositDoc = {
  _id:          'winin-msg-abc',
  emailId:      'msg-abc',
  emailFrom:    'info@notifications.evertecinc.com',
  emailSubject: 'Pedro Ithier-(787) 503-4109 te pagó $50.00',
  receivedAt:   new Date('2026-04-22T17:00:00Z'),

  extracted: {
    customerName:   'Pedro Ithier',
    phone:          '7875034109',
    amount:         50.00,
    promoCode:      null,
    isFirstDeposit: false,
    rawMessage:     'raw email body',
    source:         'ATH Movil',           // IWCS-label form (NOT the enum form)
    defaultReason:  'ATH Movil 4/22/2026 1:00pm Devo',
  },
  wallet: {
    phone:       '7875034109',
    customer:    null,
    balance:     null,
    lookedUpAt:  new Date('2026-04-22T17:00:00Z'),
  },
  match: { overall: 'unverified', nameMatch: false, phoneFound: false, notes: null },

  status:     'approved',
  createdAt:  new Date('2026-04-22T17:00:00Z'),
  updatedAt:  new Date('2026-04-22T17:00:30Z'),

  approvedAt:        new Date('2026-04-22T17:00:30Z'),
  approvedBy:        'user-carlos',
  approvedAmount:    null,                 // Carlos didn't override the parsed value
  approvedNote:      null,
  rejectedAt:        null,
  rejectedBy:        null,
  rejectionReason:   null,
  execution:         null,
  evidenceScreenshots: [],
};

const validUser = { userId: 'u-1', name: 'Carlos D.', email: 'carlos@winpr.example' };

beforeEach(() => {
  vi.resetAllMocks();
  process.env.WININ_OPERATOR_MEMO = 'bot-approved-1';
});

// ═══════════════════════════════════════════════════════════════════════════
// mapDocToCandidate
// ═══════════════════════════════════════════════════════════════════════════

describe('mapDocToCandidate', () => {
  it('produces a valid DepositCandidate for an ATH-Móvil doc', () => {
    const c = mapDocToCandidate(validDoc);
    expect(c).toEqual({
      customer_name:   'Pedro Ithier',
      customer_phone:  '7875034109',
      customer_email:  'info@notifications.evertecinc.com',
      source:          'ATH-Móvil',
      amount_cents:    5000,
      transaction_ref: 'msg-abc',
      raw_email_id:    'msg-abc',
      // 2026-05-14 — ledger work: receivedAt is propagated so that
      // computeIdempotencyKey can build its human-readable date prefix.
      received_at:     new Date('2026-04-22T17:00:00.000Z'),
    });
  });

  it('recovers the typed DepositSource from emailFrom (not from extracted.source)', () => {
    // extracted.source is the IWCS label "ATH Movil"; the source-router
    // must re-derive 'ATH-Móvil' from the From header.
    const c = mapDocToCandidate(validDoc);
    expect(c.source).toBe('ATH-Móvil');
  });

  describe('resend-stable transaction_ref (G3 cutover)', () => {
    const athDoc = (emailId: string): WininDepositDoc => ({
      ...validDoc,
      emailId,
      _id: `winin-${emailId}`,
      extracted: { ...validDoc.extracted, athTimestamp: '2026-04-22T17:36:34.000Z' },
    });

    it('uses the payment ref (phone+amount+athTimestamp), NOT the emailId, when the ATH Fecha is present', () => {
      const c = mapDocToCandidate(athDoc('msg-first'));
      expect(c.transaction_ref).toBe('ATH-7875034109-5000-2026-04-22T17:36:34.000Z');
      expect(c.raw_email_id).toBe('msg-first');   // email trace stays the message-id
    });

    it('is IDENTICAL across resends of one payment (different emailId, same Fecha) — the double-credit fix', () => {
      const first  = mapDocToCandidate(athDoc('msg-first'));
      const resend = mapDocToCandidate(athDoc('msg-resend'));
      expect(first.transaction_ref).toBe(resend.transaction_ref);   // same ref → deduped
      expect(first.raw_email_id).not.toBe(resend.raw_email_id);     // but distinct email trace
    });

    it('falls back to the emailId when the Fecha is absent (non-ATH / legacy body)', () => {
      const c = mapDocToCandidate(validDoc);   // validDoc has no athTimestamp
      expect(c.transaction_ref).toBe('msg-abc');
    });
  });

  it('prefers approvedAmount over extracted.amount when set', () => {
    const c = mapDocToCandidate({ ...validDoc, approvedAmount: 75 });
    expect(c.amount_cents).toBe(7500);
  });

  it('falls back to extracted.amount when approvedAmount is null', () => {
    const c = mapDocToCandidate({ ...validDoc, approvedAmount: null });
    expect(c.amount_cents).toBe(5000);
  });

  it('throws DepositMappingError when emailFrom is unrecognized', () => {
    expect(() => mapDocToCandidate({ ...validDoc, emailFrom: 'random@example.com' }))
      .toThrow(DepositMappingError);
  });

  it('throws DepositMappingError when the amount is non-positive', () => {
    expect(() => mapDocToCandidate({
      ...validDoc,
      approvedAmount: null,
      extracted: { ...validDoc.extracted, amount: 0 },
    })).toThrow(DepositMappingError);
  });

  it('throws DepositMappingError when phone is empty', () => {
    expect(() => mapDocToCandidate({
      ...validDoc,
      extracted: { ...validDoc.extracted, phone: '' },
    })).toThrow(/phone/);
  });

  it('allows an empty customerName (ATH no-name senders) — the verify gate handles it', () => {
    const c = mapDocToCandidate({
      ...validDoc,
      extracted: { ...validDoc.extracted, customerName: '' },
    });
    expect(c.customer_name).toBe('');
    expect(c.customer_phone).toBe(validDoc.extracted.phone);
  });

  it('rounds cents half-up to defeat float drift', () => {
    const c = mapDocToCandidate({ ...validDoc, approvedAmount: 4.005 });
    // 4.005 * 100 = 400.5 → round half-up = 401
    expect(c.amount_cents).toBe(401);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// buildGraphInput
// ═══════════════════════════════════════════════════════════════════════════

describe('buildGraphInput', () => {
  it('prefers approvedNote over defaultReason for the reason note', () => {
    const i = buildGraphInput({
      ...validDoc,
      approvedNote: 'Operator override — ATH Movil 4/22/2026 859am Devo',
    }, validUser);
    expect(i.reasonNote).toBe('Operator override — ATH Movil 4/22/2026 859am Devo');
  });

  it('falls back to defaultReason when approvedNote is null/empty', () => {
    const i = buildGraphInput({ ...validDoc, approvedNote: null }, validUser);
    expect(i.reasonNote).toBe('ATH Movil 4/22/2026 1:00pm Devo');
  });

  it('returns null reasonNote when both fields are empty', () => {
    const i = buildGraphInput({
      ...validDoc,
      approvedNote:                                       null,
      extracted: { ...validDoc.extracted, defaultReason: undefined },
    }, validUser);
    expect(i.reasonNote).toBeNull();
  });

  it('reads operatorMemo from env at call time (not import time)', () => {
    process.env.WININ_OPERATOR_MEMO = 'changed-after-import';
    const i = buildGraphInput(validDoc, validUser);
    expect(i.operatorMemo).toBe('changed-after-import');
  });

  it('passes through the approving user verbatim', () => {
    const i = buildGraphInput(validDoc, validUser);
    expect(i.user).toEqual(validUser);
  });

  it('treats whitespace-only approvedNote as empty (falls back to defaultReason)', () => {
    const i = buildGraphInput({ ...validDoc, approvedNote: '   ' }, validUser);
    expect(i.reasonNote).toBe('ATH Movil 4/22/2026 1:00pm Devo');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// preflightCheck — pre-graph gate (avoids stuck-approved rows)
// ═══════════════════════════════════════════════════════════════════════════

describe('preflightCheck', () => {
  it('passes when WININ_OPERATOR_MEMO is set to a non-Carlos value', () => {
    const r = preflightCheck(validDoc);
    expect(r.ok).toBe(true);
  });

  it('refuses with operator_memo_unset when env is empty', () => {
    delete process.env.WININ_OPERATOR_MEMO;
    const r = preflightCheck(validDoc);
    expect(r.ok).toBe(false);
    expect(r.reasonCode).toBe('operator_memo_unset');
  });

  it('refuses when memo equals Carlos\'s personal nickname', () => {
    process.env.WININ_OPERATOR_MEMO = 'deal approved';
    const r = preflightCheck(validDoc);
    expect(r.ok).toBe(false);
    expect(r.reasonCode).toBe('operator_memo_unset');
    expect(r.reason).toContain('Carlos');
  });

  it('refuses with amount_over_cap when WININ_MAX_DEPOSIT_CENTS is set below the deposit', () => {
    process.env.WININ_MAX_DEPOSIT_CENTS = '1000';   // $10 cap
    const r = preflightCheck({ ...validDoc, approvedAmount: 50 });  // $50 deposit
    expect(r.ok).toBe(false);
    expect(r.reasonCode).toBe('amount_over_cap');
    delete process.env.WININ_MAX_DEPOSIT_CENTS;
  });

  it('passes when WININ_MAX_DEPOSIT_CENTS is unset (no cap)', () => {
    delete process.env.WININ_MAX_DEPOSIT_CENTS;
    const r = preflightCheck({ ...validDoc, approvedAmount: 1_000_000 });
    expect(r.ok).toBe(true);
  });

  it('mirrors runGate by refusing on non-positive amount', () => {
    const r = preflightCheck({
      ...validDoc,
      approvedAmount: null,
      extracted: { ...validDoc.extracted, amount: 0 },
    });
    expect(r.ok).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// runDepositGraphForProposal
// ═══════════════════════════════════════════════════════════════════════════

describe('runDepositGraphForProposal', () => {
  it('invokes runWininDepositGraph with the built input', async () => {
    (runWininDepositGraph as Mock).mockResolvedValue({
      outcome: 'saved', reasonCode: 'saved', reason: 'ok',
    });
    await runDepositGraphForProposal(validDoc, validUser);
    expect(runWininDepositGraph).toHaveBeenCalledTimes(1);
    const [input] = (runWininDepositGraph as Mock).mock.calls[0]!;
    expect(input.candidate.customer_phone).toBe('7875034109');
    expect(input.candidate.source).toBe('ATH-Móvil');
    expect(input.operatorMemo).toBe('bot-approved-1');
    expect(input.user).toEqual(validUser);
  });

  it('returns the graph result verbatim on success', async () => {
    (runWininDepositGraph as Mock).mockResolvedValue({
      outcome: 'saved', reasonCode: 'saved', reason: 'ok',
      ledgerRef: 'LEDGER-42', balanceBefore: 0, balanceAfter: 50,
    });
    const result = await runDepositGraphForProposal(validDoc, validUser);
    expect(result.outcome).toBe('saved');
    expect(result.ledgerRef).toBe('LEDGER-42');
    expect(result.balanceAfter).toBe(50);
  });

  it('propagates DepositMappingError without calling the graph', async () => {
    await expect(
      runDepositGraphForProposal({ ...validDoc, emailFrom: 'bogus@example.com' }, validUser),
    ).rejects.toBeInstanceOf(DepositMappingError);
    expect(runWininDepositGraph).not.toHaveBeenCalled();
  });

  it('propagates graph throws so the caller can decide how to handle them', async () => {
    (runWininDepositGraph as Mock).mockRejectedValue(new Error('mongo unavailable'));
    await expect(runDepositGraphForProposal(validDoc, validUser)).rejects.toThrow(/mongo unavailable/);
  });
});
