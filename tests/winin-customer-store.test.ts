// Winin customer-store — single-collection contract.
//
// Two layers of testing, matching the codebase convention:
//
//   1. PURE functions (deriveCompliance, customerIdFromPhone,
//      depositToTransaction) — direct unit tests, no mocks needed.
//
//   2. Mongo-touching functions (upsertCustomerWithTransaction,
//      updateTransactionFields, applyIwcsRead, raiseFlag, listCustomers) —
//      mock `getDb` to return a spy collection. We assert the SHAPE of the
//      Mongo operations (which filters, which update operators, which
//      paths) the function emits. We do NOT simulate Mongo's update
//      semantics — that would be a fake-Mongo anti-pattern (Travis caught
//      this 2026-05-13).
//
// What this gives us:
//   ✓ Catches type drift between the customer-store API and its callers
//   ✓ Catches wrong path names ('transactions.$.status' typos, etc.)
//   ✓ Catches wrong operator choice ($set vs $push vs $addToSet)
//   ✗ Does NOT catch a bug where Mongo's actual $setOnInsert + $addToSet
//     would conflict at the path level — that's only catchable by a real
//     Mongo (integration tests, future)

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── Mongo accessor stub ─────────────────────────────────────────────────────

const updateOne        = vi.fn().mockResolvedValue({ matchedCount: 1, modifiedCount: 1, upsertedCount: 0 });
const findOne          = vi.fn().mockResolvedValue(null);
const findOneAndUpdate = vi.fn().mockResolvedValue(null);
const find             = vi.fn();
const aggregate        = vi.fn();

const fakeCollection = {
  updateOne, findOne, findOneAndUpdate, find, aggregate,
};

vi.mock('../src/db/mongo.js', () => ({
  getDb: async () => ({ collection: () => fakeCollection }),
}));

import {
  customerIdFromPhone,
  deriveCompliance,
  depositToTransaction,
  upsertCustomerWithTransaction,
  updateTransactionFields,
  applyIwcsRead,
  raiseFlag,
  clearFlag,
  getCustomer,
  getCustomerByPhone,
  getCustomerByTransactionId,
  listCustomers,
} from '../src/winin/customer-store.js';
import type {
  CustomerIwcsState, WininTransaction,
} from '../src/winin/customer-store.js';
import type { WininDepositDoc } from '../src/winin/store.js';
import { computeMatch } from '../src/winin/store.js';

beforeEach(() => {
  updateOne.mockClear();
  findOne.mockClear();
  findOneAndUpdate.mockClear();
  find.mockClear();
  aggregate.mockClear();
});

// ─── Pure: customerIdFromPhone ───────────────────────────────────────────────

describe('customerIdFromPhone', () => {
  it('produces a stable, prefixed _id from a 10-digit phone', () => {
    expect(customerIdFromPhone('7875034109')).toBe('winin-cust-7875034109');
  });

  it('rejects non-digit input so junk keys never reach Mongo', () => {
    expect(() => customerIdFromPhone('(787) 503-4109')).toThrow(/7-15 digits/);
    expect(() => customerIdFromPhone('')).toThrow();
    expect(() => customerIdFromPhone('abc')).toThrow();
  });
});

// ─── Pure: deriveCompliance ──────────────────────────────────────────────────

describe('deriveCompliance', () => {
  const baseIwcs = (over: Partial<CustomerIwcsState> = {}): CustomerIwcsState => ({
    iwcsCustomerId:      'iwcs-1',
    tradingBalanceCents: 0,
    promoBalanceCents:   0,
    accountStatus:       'Open',
    canLogOn:            true,
    excludedAreas:       'None',
    suspension:          'No',
    failedClawbacks:     null,
    verificationState:   'Verified',
    language:            'USA English',
    lastReadAt:          new Date('2026-05-13T10:00:00Z'),
    ...over,
  });

  it('returns unknown when the IWCS banner has never been read', () => {
    const v = deriveCompliance(baseIwcs({ lastReadAt: null }), new Date());
    expect(v.verdict).toBe('unknown');
    expect(v.reasons).toEqual([]);
  });

  it('returns ok for a clean banner (Open + canLogOn + no suspension/exclusion)', () => {
    const v = deriveCompliance(baseIwcs(), new Date());
    expect(v.verdict).toBe('ok');
  });

  it('blocks on non-Open account status', () => {
    const v = deriveCompliance(baseIwcs({ accountStatus: 'Closed' }), new Date());
    expect(v.verdict).toBe('block');
    expect(v.reasons[0]).toMatch(/accountStatus="Closed"/);
  });

  it('blocks on canLogOn=false', () => {
    expect(deriveCompliance(baseIwcs({ canLogOn: false }), new Date()).verdict).toBe('block');
  });

  it('blocks on non-empty active suspension', () => {
    expect(deriveCompliance(baseIwcs({ suspension: 'Yes - self-exclusion' }), new Date()).verdict).toBe('block');
  });

  it('blocks on non-default excludedAreas', () => {
    expect(deriveCompliance(baseIwcs({ excludedAreas: 'Sportsbook' }), new Date()).verdict).toBe('block');
  });

  it('collects multiple block reasons rather than short-circuiting at the first', () => {
    const v = deriveCompliance(baseIwcs({
      accountStatus: 'Closed', canLogOn: false, suspension: 'Yes',
    }), new Date());
    expect(v.reasons.length).toBe(3);
  });
});

// ─── Pure: depositToTransaction ──────────────────────────────────────────────

describe('depositToTransaction', () => {
  it('copies all deposit fields verbatim into the embedded transaction shape', () => {
    const d: WininDepositDoc = {
      _id: 'winin-msg-1', emailId: 'msg-1', emailFrom: 'a@b.c', emailSubject: 's', receivedAt: new Date('2026-05-13'),
      extracted: { customerName: 'Pedro Ithier', phone: '7875034109', amount: 50.00, promoCode: null, isFirstDeposit: false, rawMessage: '' } as any,
      wallet:    { phone: '7875034109', customer: null, balance: null, lookedUpAt: new Date() },
      match:     { overall: 'unverified', nameMatch: false, phoneFound: false, notes: null },
      status:    'pending',
      createdAt: new Date('2026-05-13'),
      updatedAt: new Date('2026-05-13'),
      approvedAt: null, approvedBy: null, approvedAmount: null, approvedNote: null,
      rejectedAt: null, rejectedBy: null, rejectionReason: null,
      execution: null,
      evidenceScreenshots: [],
    };
    const t = depositToTransaction(d);
    expect(t._id).toBe('winin-msg-1');
    expect(t.extracted.amount).toBe(50.00);          // amount preserved as float (Travis 2026-05-13: "don't convert")
    expect(t.extracted.phone).toBe('7875034109');
    expect(t.status).toBe('pending');
    expect(t.evidenceScreenshots).toEqual([]);
  });

  it('preserves confirmationEmail when present (post-execution rows)', () => {
    const d: WininDepositDoc = {
      _id: 'winin-msg-2', emailId: 'msg-2', emailFrom: 'a@b.c', emailSubject: 's', receivedAt: new Date(),
      extracted: { customerName: 'X', phone: '7875034109', amount: 10, promoCode: null, isFirstDeposit: false, rawMessage: '' } as any,
      wallet: { phone: '7875034109', customer: 'X', balance: 0, lookedUpAt: new Date() },
      match:  { overall: 'match', nameMatch: true, phoneFound: true, notes: null },
      status: 'executed',
      createdAt: new Date(), updatedAt: new Date(),
      approvedAt: new Date(), approvedBy: 'auto', approvedAmount: 10, approvedNote: 'X',
      rejectedAt: null, rejectedBy: null, rejectionReason: null,
      execution: { txId: 't1', balanceBefore: 0, balanceAfter: 10, voucherApplied: null, executedAt: new Date(), evidenceScreenshot: null, error: null },
      evidenceScreenshots: [],
      confirmationEmail: { sent: true, sentAt: new Date(), threadId: 'tid', error: null },
    };
    const t = depositToTransaction(d);
    expect(t.confirmationEmail).toBeDefined();
    expect(t.confirmationEmail!.sent).toBe(true);
  });
});

// ─── upsertCustomerWithTransaction — Mongo op shapes ─────────────────────────

const sampleTransaction = (): WininTransaction => ({
  _id: 'winin-msg-1', emailId: 'msg-1', emailFrom: 'a', emailSubject: 's', receivedAt: new Date(),
  extracted: { customerName: 'Pedro Ithier', phone: '7875034109', amount: 50, promoCode: null, isFirstDeposit: false, rawMessage: '' } as any,
  wallet:    { phone: '7875034109', customer: null, balance: null, lookedUpAt: new Date() },
  match:     { overall: 'unverified', nameMatch: false, phoneFound: false, notes: null },
  status:    'pending',
  createdAt: new Date(), updatedAt: new Date(),
  approvedAt: null, approvedBy: null, approvedAmount: null, approvedNote: null,
  rejectedAt: null, rejectedBy: null, rejectionReason: null,
  execution: null, evidenceScreenshots: [],
});

describe('upsertCustomerWithTransaction', () => {
  it('issues three updateOne calls: upsert customer, pull duplicate, push new', async () => {
    findOne.mockResolvedValueOnce({ _id: 'winin-cust-7875034109' } as any);

    await upsertCustomerWithTransaction({
      phone: '7875034109',
      customerName: 'Pedro Ithier',
      source: 'ATH-Móvil',
      transaction: sampleTransaction(),
    });

    expect(updateOne).toHaveBeenCalledTimes(3);

    // Op1: upsert customer skeleton — keyed by _id, upsert:true, $setOnInsert
    // covers identity/iwcs/compliance/flags/transactions, $addToSet on aliases.
    const [op1Filter, op1Update, op1Opts] = updateOne.mock.calls[0];
    expect(op1Filter).toEqual({ _id: 'winin-cust-7875034109' });
    expect(op1Opts).toEqual({ upsert: true });
    expect(op1Update.$setOnInsert).toMatchObject({
      _id: 'winin-cust-7875034109',
      'identity.phone': '7875034109',
      'identity.canonicalName': 'Pedro Ithier',
      'iwcs.lastReadAt': null,
    });
    expect(op1Update.$setOnInsert.transactions).toEqual([]);
    expect(op1Update.$setOnInsert.flags).toEqual([]);
    expect(op1Update.$set.updatedAt).toBeInstanceOf(Date);
    expect(op1Update.$addToSet).toEqual({ 'identity.aliases': 'Pedro Ithier' });

    // Op2: $pull any existing transaction with this _id (idempotency)
    const [op2Filter, op2Update] = updateOne.mock.calls[1];
    expect(op2Filter).toEqual({ _id: 'winin-cust-7875034109' });
    expect(op2Update.$pull).toEqual({ transactions: { _id: 'winin-msg-1' } });

    // Op3: $push the new transaction
    const [op3Filter, op3Update] = updateOne.mock.calls[2];
    expect(op3Filter).toEqual({ _id: 'winin-cust-7875034109' });
    expect(op3Update.$push.transactions._id).toBe('winin-msg-1');
    expect(op3Update.$push.transactions.extracted.amount).toBe(50);
    expect(op3Update.$set.updatedAt).toBeInstanceOf(Date);
  });

  it('rejects bad inputs at the boundary so junk never lands in Mongo', async () => {
    await expect(upsertCustomerWithTransaction({
      phone: '(787) 503-4109' as any, customerName: 'X',
      source: 'ATH-Móvil', transaction: sampleTransaction(),
    })).rejects.toThrow(/7-15 digits/);

    await expect(upsertCustomerWithTransaction({
      phone: '7875034109', customerName: '   ',
      source: 'ATH-Móvil', transaction: sampleTransaction(),
    })).rejects.toThrow(/customerName/);

    expect(updateOne).not.toHaveBeenCalled();
  });

  it('normalizes the customerName (trim + collapse whitespace) before write', async () => {
    findOne.mockResolvedValueOnce({} as any);
    await upsertCustomerWithTransaction({
      phone: '7875034109', customerName: '  Pedro   Ithier  ',
      source: 'ATH-Móvil', transaction: sampleTransaction(),
    });
    const [, op1Update] = updateOne.mock.calls[0];
    expect(op1Update.$setOnInsert['identity.canonicalName']).toBe('Pedro Ithier');
    expect(op1Update.$addToSet['identity.aliases']).toBe('Pedro Ithier');
  });
});

// ─── updateTransactionFields — positional $ operator ────────────────────────

describe('updateTransactionFields', () => {
  it('uses the positional $ operator with transactions._id filter', async () => {
    findOneAndUpdate.mockResolvedValueOnce({ _id: 'winin-cust-7875034109' } as any);

    await updateTransactionFields('winin-msg-1', {
      status:         'approved',
      approvedAt:     new Date('2026-05-13T15:00:00Z'),
      approvedBy:     'travis',
      approvedAmount: 50,
      approvedNote:   'ATH Movil 5/13/2026',
    });

    expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
    const [filter, update, opts] = findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ 'transactions._id': 'winin-msg-1' });
    expect(opts).toEqual({ returnDocument: 'after' });

    // Every patch key gets the 'transactions.$.' prefix.
    expect(update.$set['transactions.$.status']).toBe('approved');
    expect(update.$set['transactions.$.approvedBy']).toBe('travis');
    expect(update.$set['transactions.$.approvedAmount']).toBe(50);
    expect(update.$set['transactions.$.approvedNote']).toBe('ATH Movil 5/13/2026');

    // Top-level updatedAt on the customer doc is bumped too.
    expect(update.$set['updatedAt']).toBeInstanceOf(Date);

    // updatedAt on the transaction is auto-added if not supplied.
    expect(update.$set['transactions.$.updatedAt']).toBeInstanceOf(Date);
  });

  it('returns null when no customer doc contains a transaction with that id', async () => {
    findOneAndUpdate.mockResolvedValueOnce(null);
    const r = await updateTransactionFields('winin-msg-nope', { status: 'approved' });
    expect(r).toBeNull();
  });

  it('does not overwrite a caller-supplied transactions.$.updatedAt', async () => {
    findOneAndUpdate.mockResolvedValueOnce({} as any);
    const explicit = new Date('2026-01-01T00:00:00Z');
    await updateTransactionFields('winin-msg-1', { updatedAt: explicit });
    const [, update] = findOneAndUpdate.mock.calls[0];
    expect(update.$set['transactions.$.updatedAt']).toBe(explicit);
  });
});

// ─── applyIwcsRead ───────────────────────────────────────────────────────────

describe('applyIwcsRead', () => {
  it('writes the full iwcs subdocument plus a recomputed compliance verdict', async () => {
    findOneAndUpdate.mockResolvedValueOnce({ _id: 'winin-cust-7875034109' } as any);
    await applyIwcsRead({
      phone:               '7875034109',
      iwcsCustomerId:      'iwcs-pedro-1',
      tradingBalanceCents: 12500,
      promoBalanceCents:   0,
      accountStatus:       'Open',
      canLogOn:            true,
      excludedAreas:       'None',
      suspension:          'No',
      failedClawbacks:     null,
      verificationState:   'Verified',
      language:            'USA English',
    });
    const [filter, update] = findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ _id: 'winin-cust-7875034109' });
    expect(update.$set.iwcs.iwcsCustomerId).toBe('iwcs-pedro-1');
    expect(update.$set.iwcs.lastReadAt).toBeInstanceOf(Date);
    expect(update.$set.compliance.verdict).toBe('ok');
  });

  it('flips compliance.verdict to block when the banner shows a closed account', async () => {
    findOneAndUpdate.mockResolvedValueOnce({} as any);
    await applyIwcsRead({
      phone: '7875034109', iwcsCustomerId: 'iwcs-1',
      tradingBalanceCents: 0, promoBalanceCents: 0,
      accountStatus: 'Closed', canLogOn: false, excludedAreas: null,
      suspension: null, failedClawbacks: null, verificationState: null, language: null,
    });
    const [, update] = findOneAndUpdate.mock.calls[0];
    expect(update.$set.compliance.verdict).toBe('block');
    expect(update.$set.compliance.reasons.length).toBeGreaterThan(0);
  });

  it('returns null when the customer doc does not exist yet', async () => {
    findOneAndUpdate.mockResolvedValueOnce(null);
    const r = await applyIwcsRead({
      phone: '9999999999', iwcsCustomerId: 'iwcs-x',
      tradingBalanceCents: null, promoBalanceCents: null,
      accountStatus: 'Open', canLogOn: true, excludedAreas: 'None',
      suspension: 'No', failedClawbacks: null, verificationState: 'Verified', language: 'USA English',
    });
    expect(r).toBeNull();
  });
});

// ─── raiseFlag / clearFlag ───────────────────────────────────────────────────

describe('raiseFlag', () => {
  it('pushes a new flag when no open flag with that code exists', async () => {
    findOne.mockResolvedValueOnce(null);   // no existing open flag
    await raiseFlag('winin-cust-7875034109', {
      code: 'high_value', message: '$1000', raisedBy: 'system',
    });
    expect(updateOne).toHaveBeenCalledTimes(1);
    const [filter, update] = updateOne.mock.calls[0];
    expect(filter).toEqual({ _id: 'winin-cust-7875034109' });
    expect(update.$push.flags.code).toBe('high_value');
    expect(update.$push.flags.clearedAt).toBeNull();
  });

  it('does not push when an open flag with the same code already exists', async () => {
    findOne.mockResolvedValueOnce({ _id: 'winin-cust-7875034109' } as any);
    await raiseFlag('winin-cust-7875034109', {
      code: 'high_value', message: 'duplicate', raisedBy: 'system',
    });
    expect(updateOne).not.toHaveBeenCalled();
  });
});

describe('clearFlag', () => {
  it('uses the positional $ to mark the open flag with that code as cleared', async () => {
    await clearFlag('winin-cust-7875034109', 'high_value', 'travis');
    expect(updateOne).toHaveBeenCalledTimes(1);
    const [filter, update] = updateOne.mock.calls[0];
    expect(filter).toEqual({
      _id: 'winin-cust-7875034109',
      'flags.code': 'high_value',
      'flags.clearedAt': null,
    });
    expect(update.$set['flags.$.clearedBy']).toBe('travis');
    expect(update.$set['flags.$.clearedAt']).toBeInstanceOf(Date);
  });
});

// ─── Reads ───────────────────────────────────────────────────────────────────

describe('reads', () => {
  it('getCustomer queries by _id', async () => {
    findOne.mockResolvedValueOnce({ _id: 'winin-cust-x' } as any);
    await getCustomer('winin-cust-x');
    expect(findOne).toHaveBeenCalledWith({ _id: 'winin-cust-x' });
  });

  it('getCustomerByPhone constructs the _id and delegates', async () => {
    findOne.mockResolvedValueOnce(null);
    await getCustomerByPhone('7875034109');
    expect(findOne).toHaveBeenCalledWith({ _id: 'winin-cust-7875034109' });
  });

  it('getCustomerByTransactionId queries by embedded transactions._id', async () => {
    findOne.mockResolvedValueOnce(null);
    await getCustomerByTransactionId('winin-msg-1');
    expect(findOne).toHaveBeenCalledWith({ 'transactions._id': 'winin-msg-1' });
  });

  it('listCustomers filters by open flag when requested', async () => {
    const toArray = vi.fn().mockResolvedValue([]);
    const limit   = vi.fn(() => ({ toArray }));
    const sort    = vi.fn(() => ({ limit }));
    find.mockReturnValueOnce({ sort });
    await listCustomers({ withOpenFlag: true, limit: 10 });
    expect(find).toHaveBeenCalledWith({ flags: { $elemMatch: { clearedAt: null } } });
    expect(sort).toHaveBeenCalledWith({ updatedAt: -1 });
    expect(limit).toHaveBeenCalledWith(10);
  });

  it('listCustomers filters by compliance block when requested', async () => {
    const toArray = vi.fn().mockResolvedValue([]);
    const limit   = vi.fn(() => ({ toArray }));
    const sort    = vi.fn(() => ({ limit }));
    find.mockReturnValueOnce({ sort });
    await listCustomers({ complianceBlock: true });
    expect(find).toHaveBeenCalledWith({ 'compliance.verdict': 'block' });
  });
});

// ─── computeMatch: inconclusive lookups are never a rejection ──────────────
// See the 2026-07-21 incident note in winin-deposit-ingest-graph.test.ts.
describe('computeMatch — verified flag gates the reject branch', () => {
  const extracted = {
    customerName: 'Pedro Ithier',
    phone: '7875034109',
    amount: 50,
    promoCode: null,
    isFirstDeposit: false,
    rawMessage: '',
  } as any;

  it('returns unverified (NOT mismatch) when the lookup was inconclusive', () => {
    const m = computeMatch(extracted, {
      phone: '7875034109', customer: null, balance: null,
      lookedUpAt: new Date(), verified: false,
    } as any);
    expect(m.overall).toBe('unverified');
    expect(m.notes).toMatch(/NOT rejected/);
  });

  it('still returns mismatch for a conclusive "not enrolled" read', () => {
    const m = computeMatch(extracted, {
      phone: '7875034109', customer: null, balance: null,
      lookedUpAt: new Date(), verified: true,
    } as any);
    expect(m.overall).toBe('mismatch');
    expect(m.notes).toBe('phone not found in IWCS');
  });

  it('treats a legacy row with no verified field as conclusive', () => {
    const m = computeMatch(extracted, {
      phone: '7875034109', customer: null, balance: null, lookedUpAt: new Date(),
    } as any);
    expect(m.overall).toBe('mismatch');
  });

  it('still matches a found customer regardless of the flag', () => {
    const m = computeMatch(extracted, {
      phone: '7875034109', customer: 'Pedro Ithier', balance: 10,
      lookedUpAt: new Date(), verified: true,
    } as any);
    expect(m.overall).toBe('match');
  });
});

describe('computeMatch — no-name (ATH null) uses email fallback / holds for review', () => {
  const base = { phone: '7879670491', amount: 5, promoCode: null, isFirstDeposit: false, rawMessage: '' };
  const wallet = { phone: '7879670491', customer: 'Pedro Alamo', balance: 5, lookedUpAt: new Date(), verified: true };

  it('email address confirms identity → match', () => {
    const m = computeMatch({ ...base, customerName: '', customerEmail: 'alamop64@gmail.com' } as any, { ...wallet } as any);
    expect(m.overall).toBe('match');
  });
  it('no name and email does NOT confirm → unverified (held, not rejected)', () => {
    const m = computeMatch({ ...base, customerName: '', customerEmail: 'xyz123@gmail.com' } as any, { ...wallet } as any);
    expect(m.overall).toBe('unverified');
  });
  it('genuinely different name still rejects', () => {
    const m = computeMatch({ ...base, customerName: 'Maria Garcia', customerEmail: 'maria@gmail.com' } as any, { ...wallet } as any);
    expect(m.overall).toBe('mismatch');
  });
});
