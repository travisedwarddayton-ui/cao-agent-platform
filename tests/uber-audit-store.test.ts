// Tests for the audit-store denormalisation helpers.
//
// We don't connect to Mongo here — we verify the SHAPE of the doc that
// recordUberReconAttempt would write by mocking getDb() and capturing the
// insertOne payload. Proves that the denormalised fields required by
// `pattern_strict_zero_with_diff_residual.md` gate #4 are set correctly:
// uberTransactionId, mappedLinesTotal, residualAmount, residualAccountId.

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the mongo getter BEFORE importing the audit store.
const mockInsertOne   = vi.fn();
const mockCountDocs   = vi.fn().mockResolvedValue(0);
const mockUpdateOne   = vi.fn();
const mockCreateIndex = vi.fn();
const mockCollection  = {
  insertOne:      mockInsertOne,
  countDocuments: mockCountDocs,
  updateOne:      mockUpdateOne,
  createIndex:    mockCreateIndex,
  find:           vi.fn(() => ({ toArray: async () => [] })),
  aggregate:      vi.fn(() => ({ toArray: async () => [] })),
};
vi.mock('../src/db/mongo.js', () => ({
  getDb: async () => ({ collection: () => mockCollection }),
}));

import { recordUberReconAttempt } from '../src/reconciliation/uber-audit-store.js';
import type {
  DepositPlanEstimate,
  DepositPlanActual,
  UberPayout,
  StoreTriple,
} from '../src/reconciliation/uber-commit-types.js';

const QUAIL_TRIPLE: StoreTriple = {
  uemStoreId:          'quail-roost-uem-id',
  uemStoreName:        'CAO Bakery & Cafe (Quail Roost)',
  r365Location:        '21 - Quail Roost',
  r365CheckingAccount: '14033 - Quail Roost -1813',
  lastVerifiedAt:      new Date('2026-05-01'),
};

const QUAIL_PAYOUT: UberPayout = {
  totalPayout:                    1718.87,
  earnings:                       2593.22,
  marketing:                      -214.57,
  uberFees:                       -635.33,
  netOrderErrorAdjustments:       -24.45,
  netTaxes:                       0.00,
  taxOnEarnings:                  179.18,
  taxOnNetOrderErrorAdjustments:  -1.72,
  marketplaceFacilitatorTax:      -177.46,
  settlementDate:                 '2026-05-12',
  transactionId:                  'A8F7NHKPOD8TQ5Y',
  readAt:                         '2026-05-14T20:43:00Z',
};

const ESTIMATE: DepositPlanEstimate = {
  mappedAdjustments: [
    { glAccount: '70500 - Marketing & Advertising',           amount: -214.57, sourceLine: 'marketing' },
    { glAccount: '50603 - Delivery /Commission - Third party',amount: -635.33, sourceLine: 'uberFees'  },
    { glAccount: '45000 - Refunds',                            amount: -24.45,  sourceLine: 'noeAdj'    },
    { glAccount: '23002 - Uber - Market Place Facilitator - Taxes paid', amount: -177.46, sourceLine: 'mktFacTax' },
  ],
  estimatedDiff:        -1.88,
  diffWithinSoftCap:    true,
  diffSoftCap:          2.00,
  expectedDepositTotal: 1718.87,
};

const ACTUAL: DepositPlanActual = {
  ...ESTIMATE,
  adjustments: [
    ...ESTIMATE.mappedAdjustments,
    { glAccount: '44500 - Ubereats /Diff', amount: -1.88, sourceLine: 'diff' },
  ],
  diffAmount:          -1.88,
  liveTotalBeforeDiff: 1720.75,
};

beforeEach(() => {
  mockInsertOne.mockReset();
  mockCountDocs.mockResolvedValue(0);
});

describe('recordUberReconAttempt — denormalised fields (gate #4)', () => {
  it('sets denormalised fields from an Estimate plan', async () => {
    await recordUberReconAttempt({
      runId:              'test-run-1',
      locationCode:       '21 - Quail Roost',
      payPeriodStart:     '2026-05-04',
      payPeriodEnd:       '2026-05-10',
      triple:             QUAIL_TRIPLE,
      uberPayout:         QUAIL_PAYOUT,
      toastInPeriodTotal: 2772.56,
      plan:               ESTIMATE,
      source:             'cron',
      user:               { userId: 'u1', userName: 'U', userEmail: 'u@x' },
    });
    expect(mockInsertOne).toHaveBeenCalledOnce();
    const doc = mockInsertOne.mock.calls[0][0];
    expect(doc.uberTransactionId).toBe('A8F7NHKPOD8TQ5Y');
    expect(doc.mappedLinesTotal).toBe(-1051.81);             // sum of 4 mapped rows
    expect(doc.residualAmount).toBe(-1.88);                  // estimate's estimatedDiff
    expect(doc.residualAccountId).toBe('44500 - Ubereats /Diff');
  });

  it('sets denormalised fields from an Actual plan (post-live-/Diff)', async () => {
    await recordUberReconAttempt({
      runId:              'test-run-2',
      locationCode:       '21 - Quail Roost',
      payPeriodStart:     '2026-05-04',
      payPeriodEnd:       '2026-05-10',
      triple:             QUAIL_TRIPLE,
      uberPayout:         QUAIL_PAYOUT,
      toastInPeriodTotal: 2772.56,
      plan:               ACTUAL,
      source:             'cron',
      user:               { userId: 'u1', userName: 'U', userEmail: 'u@x' },
    });
    const doc = mockInsertOne.mock.calls[0][0];
    expect(doc.mappedLinesTotal).toBe(-1051.81);
    expect(doc.residualAmount).toBe(-1.88);
    expect(doc.residualAccountId).toBe('44500 - Ubereats /Diff');
    // Plan is the full actual plan (5 rows).
    expect(doc.plan.adjustments).toHaveLength(5);
  });

  it('handles a null plan (pre-compute refusal)', async () => {
    await recordUberReconAttempt({
      runId:              'test-run-3',
      locationCode:       '21 - Quail Roost',
      payPeriodStart:     '2026-05-04',
      payPeriodEnd:       '2026-05-10',
      triple:             QUAIL_TRIPLE,
      uberPayout:         null,
      toastInPeriodTotal: null,
      plan:               null,
      source:             'operator',
      user:               { userId: 'u1', userName: 'U', userEmail: 'u@x' },
    });
    const doc = mockInsertOne.mock.calls[0][0];
    expect(doc.uberTransactionId).toBeNull();
    expect(doc.mappedLinesTotal).toBeNull();
    expect(doc.residualAmount).toBeNull();
    expect(doc.residualAccountId).toBeNull();
  });
});
