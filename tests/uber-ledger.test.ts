// Ledger state-machine tests. Mocks Mongo; verifies legal transitions,
// rejection of illegal transitions, optimistic-concurrency contention, and
// the operator-action paths.

import { describe, it, expect, vi, beforeEach } from 'vitest';

// In-memory rows that survive across the same test.
let store: Map<string, any>;

const mockCol = {
  findOne: vi.fn(async (q: any) => store.get(q._id) ?? null),
  insertOne: vi.fn(async (doc: any) => {
    if (store.has(doc._id)) {
      const err: any = new Error('duplicate key');
      err.code = 11000;
      throw err;
    }
    store.set(doc._id, structuredClone(doc));
    return { acknowledged: true };
  }),
  findOneAndUpdate: vi.fn(async (filter: any, update: any) => {
    const cur = store.get(filter._id);
    if (!cur) return null;
    if (filter.state !== undefined) {
      if (filter.state.$ne !== undefined) {
        if (cur.state === filter.state.$ne) return null;
      } else if (cur.state !== filter.state) {
        return null;
      }
    }
    const $set = update.$set ?? {};
    Object.assign(cur, $set);
    if (update.$inc) {
      for (const [k, v] of Object.entries(update.$inc)) cur[k] = (cur[k] ?? 0) + (v as number);
    }
    store.set(filter._id, cur);
    return cur;     // newer mongo driver returns the doc directly when returnDocument: 'after'
  }),
  updateMany: vi.fn(async (filter: any, update: any) => {
    let count = 0;
    for (const row of store.values()) {
      if (filter.state && row.state !== filter.state) continue;
      if (filter.expectedSettlementDate?.$lte && row.expectedSettlementDate > filter.expectedSettlementDate.$lte) continue;
      Object.assign(row, update.$set ?? {});
      count += 1;
    }
    return { modifiedCount: count };
  }),
  find: vi.fn(() => ({
    sort: () => ({
      limit: () => ({
        toArray: async () => Array.from(store.values()),
      }),
    }),
  })),
  createIndex: vi.fn(async () => 'ok'),
};

vi.mock('../src/db/mongo.js', () => ({
  getDb: async () => ({ collection: () => mockCol }),
}));

import {
  ensureLedgerRow,
  transitionLedger,
  promoteExpiredToReady,
  getLedgerRow,
  listLedger,
  getLedgerBoard,
  operatorReQueue,
  operatorMarkApproved,
} from '../src/reconciliation/uber-ledger.js';

beforeEach(() => {
  store = new Map();
});

const QUAIL = {
  locationCode:           '21 - Quail Roost',
  payPeriodStart:         '2026-05-04',
  payPeriodEnd:           '2026-05-10',
  expectedSettlementDate: '2026-05-12',
};

describe('ensureLedgerRow — idempotent insert', () => {
  it('creates a row in `expected` state on first call', async () => {
    const row = await ensureLedgerRow(QUAIL);
    expect(row.state).toBe('expected');
    expect(row.attemptCount).toBe(0);
    expect(row.needsOperatorReview).toBe(false);
    expect(row._id).toBe('21 - Quail Roost:2026-05-04');
  });

  it('is a no-op on second call (returns existing row, never overwrites)', async () => {
    const a = await ensureLedgerRow(QUAIL);
    // Simulate someone advanced the state in between.
    await transitionLedger({
      locationCode:   QUAIL.locationCode,
      payPeriodStart: QUAIL.payPeriodStart,
      fromState:      'expected',
      toState:        'ready',
    });
    const b = await ensureLedgerRow(QUAIL);
    expect(b._id).toBe(a._id);
    expect(b.state).toBe('ready');     // PRESERVED, not reset
  });
});

describe('transitionLedger — legal transitions', () => {
  it('expected → ready → running → approved is the happy path', async () => {
    await ensureLedgerRow(QUAIL);
    let r = await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'expected', toState: 'ready' });
    expect(r.ok).toBe(true);
    r = await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'ready', toState: 'running', fields: { bumpAttempt: true, lastRunId: 'run-1', lastRunStartedAt: new Date() } });
    expect(r.ok).toBe(true);
    expect(r.row!.attemptCount).toBe(1);
    expect(r.row!.lastRunId).toBe('run-1');
    r = await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'running', toState: 'approved', fields: { bdNumber: 'BD072305', diffAmount: -1.88, residualAccountId: '44500 - Ubereats /Diff' } });
    expect(r.ok).toBe(true);
    expect(r.row!.state).toBe('approved');
    expect(r.row!.bdNumber).toBe('BD072305');
    expect(r.row!.diffAmount).toBe(-1.88);
    expect(r.row!.needsOperatorReview).toBe(false);
  });

  it('flags needsOperatorReview when transitioning to escalated', async () => {
    await ensureLedgerRow(QUAIL);
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'expected', toState: 'ready' });
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'ready', toState: 'running', fields: { bumpAttempt: true } });
    const r = await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'running', toState: 'escalated', fields: { lastReasonCode: 'diff_sign_drift', lastReason: 'sign flipped' } });
    expect(r.ok).toBe(true);
    expect(r.row!.needsOperatorReview).toBe(true);
    expect(r.row!.lastReasonCode).toBe('diff_sign_drift');
  });
});

describe('transitionLedger — illegal transitions', () => {
  it('rejects expected → approved (must go through ready + running)', async () => {
    await ensureLedgerRow(QUAIL);
    const r = await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'expected', toState: 'approved' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('illegal_transition');
    const stored = await getLedgerRow(QUAIL.locationCode, QUAIL.payPeriodStart);
    expect(stored!.state).toBe('expected');  // unchanged
  });

  it('rejects approved → anything (terminal)', async () => {
    await ensureLedgerRow(QUAIL);
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'expected', toState: 'ready' });
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'ready', toState: 'running', fields: { bumpAttempt: true } });
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'running', toState: 'approved' });
    const r = await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'approved', toState: 'ready' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('illegal_transition');
  });
});

describe('transitionLedger — optimistic concurrency', () => {
  it('returns stale_from_state when the row has moved past the expected fromState', async () => {
    await ensureLedgerRow(QUAIL);
    // First caller wins.
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'expected', toState: 'ready' });
    // Second caller, with stale fromState=expected, loses.
    const r = await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'expected', toState: 'ready' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('stale_from_state');
    expect(r.row!.state).toBe('ready');
  });

  it('returns row_not_found if the ledger row doesn\'t exist', async () => {
    const r = await transitionLedger({ locationCode: 'X', payPeriodStart: '2026-01-05', fromState: 'expected', toState: 'ready' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('row_not_found');
  });
});

describe('promoteExpiredToReady', () => {
  it('promotes only expired expected rows', async () => {
    await ensureLedgerRow({ ...QUAIL, expectedSettlementDate: '2026-05-12' });
    await ensureLedgerRow({ ...QUAIL, payPeriodStart: '2026-05-11', payPeriodEnd: '2026-05-17', expectedSettlementDate: '2026-05-19' });
    const moved = await promoteExpiredToReady(new Date('2026-05-13T00:00:00Z'));
    expect(moved).toBe(1);
    const r1 = await getLedgerRow(QUAIL.locationCode, '2026-05-04');
    const r2 = await getLedgerRow(QUAIL.locationCode, '2026-05-11');
    expect(r1!.state).toBe('ready');      // settlement 5/12 ≤ asOf 5/13 — moves
    expect(r2!.state).toBe('expected');   // settlement 5/19 > asOf 5/13 — stays
  });
});

describe('operatorReQueue', () => {
  it('moves escalated → ready with note', async () => {
    await ensureLedgerRow(QUAIL);
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'expected', toState: 'ready' });
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'ready', toState: 'running', fields: { bumpAttempt: true } });
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'running', toState: 'escalated', fields: { lastReasonCode: 'diff_sign_drift' } });
    const r = await operatorReQueue({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, operatorNote: 'reviewed; cleared' });
    expect(r.ok).toBe(true);
    expect(r.row!.state).toBe('ready');
    expect(r.row!.operatorNote).toBe('reviewed; cleared');
    expect(r.row!.lastReasonCode).toBeNull();
  });

  it('rejects re-queue from approved (terminal)', async () => {
    await ensureLedgerRow(QUAIL);
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'expected', toState: 'ready' });
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'ready', toState: 'running', fields: { bumpAttempt: true } });
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'running', toState: 'approved' });
    const r = await operatorReQueue({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('illegal_transition');
  });
});

describe('operatorMarkApproved', () => {
  it('forces approved from any non-terminal state with audit note', async () => {
    await ensureLedgerRow(QUAIL);
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'expected', toState: 'ready' });
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'ready', toState: 'running', fields: { bumpAttempt: true } });
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'running', toState: 'escalated', fields: { lastReasonCode: 'diff_sign_drift' } });
    const r = await operatorMarkApproved({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, bdNumber: 'BD072305', operatorNote: 'manually completed in R365 after reviewing the schema change' });
    expect(r.ok).toBe(true);
    expect(r.row!.state).toBe('approved');
    expect(r.row!.bdNumber).toBe('BD072305');
    expect(r.row!.needsOperatorReview).toBe(false);
  });
});

describe('board + list views', () => {
  it('getLedgerBoard groups rows by state', async () => {
    await ensureLedgerRow(QUAIL);
    await ensureLedgerRow({ ...QUAIL, payPeriodStart: '2026-04-27', payPeriodEnd: '2026-05-03', expectedSettlementDate: '2026-05-05' });
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: '2026-04-27', fromState: 'expected', toState: 'ready' });
    const board = await getLedgerBoard();
    expect(board.expected).toHaveLength(1);
    expect(board.ready).toHaveLength(1);
    expect(board.approved).toHaveLength(0);
  });

  it('listLedger filters by needsOperatorReview', async () => {
    await ensureLedgerRow(QUAIL);
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'expected', toState: 'ready' });
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'ready', toState: 'running', fields: { bumpAttempt: true } });
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'running', toState: 'failed', fields: { lastReasonCode: 'r365_form_load_failed' } });
    const stuck = await listLedger({ needsOperatorReview: true });
    expect(stuck).toHaveLength(1);
    expect(stuck[0].state).toBe('failed');
  });
});

describe('operatorReject', () => {
  it('rejects a ready row → failed with operator_rejected reasonCode', async () => {
    const { operatorReject } = await import('../src/reconciliation/uber-ledger.js');
    await ensureLedgerRow(QUAIL);
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'expected', toState: 'ready' });
    const r = await operatorReject({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, operatorNote: 'store closed this week' });
    expect(r.ok).toBe(true);
    expect(r.row!.state).toBe('failed');
    expect(r.row!.lastReasonCode).toBe('operator_rejected');
    expect(r.row!.operatorNote).toBe('store closed this week');
    expect(r.row!.needsOperatorReview).toBe(true);
  });

  it('rejects an escalated row → failed', async () => {
    const { operatorReject } = await import('../src/reconciliation/uber-ledger.js');
    await ensureLedgerRow(QUAIL);
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'expected', toState: 'ready' });
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'ready', toState: 'running', fields: { bumpAttempt: true } });
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'running', toState: 'escalated', fields: { lastReasonCode: 'diff_sign_drift' } });
    const r = await operatorReject({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, operatorNote: 'confirmed wrong; do not run' });
    expect(r.ok).toBe(true);
    expect(r.row!.state).toBe('failed');
    expect(r.row!.lastReasonCode).toBe('operator_rejected');
  });

  it('refuses to reject a running row (would race the graph)', async () => {
    const { operatorReject } = await import('../src/reconciliation/uber-ledger.js');
    await ensureLedgerRow(QUAIL);
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'expected', toState: 'ready' });
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'ready', toState: 'running', fields: { bumpAttempt: true } });
    const r = await operatorReject({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, operatorNote: 'whoops' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('illegal_transition');
  });

  it('refuses to reject an approved row (terminal)', async () => {
    const { operatorReject } = await import('../src/reconciliation/uber-ledger.js');
    await ensureLedgerRow(QUAIL);
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'expected', toState: 'ready' });
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'ready', toState: 'running', fields: { bumpAttempt: true } });
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'running', toState: 'approved' });
    const r = await operatorReject({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, operatorNote: 'no' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('illegal_transition');
  });

  it('refreshes the note on an already-failed row (idempotent)', async () => {
    const { operatorReject } = await import('../src/reconciliation/uber-ledger.js');
    await ensureLedgerRow(QUAIL);
    await transitionLedger({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, fromState: 'expected', toState: 'ready' });
    await operatorReject({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, operatorNote: 'first note' });
    const r = await operatorReject({ locationCode: QUAIL.locationCode, payPeriodStart: QUAIL.payPeriodStart, operatorNote: 'updated note' });
    expect(r.ok).toBe(true);
    expect(r.row!.state).toBe('failed');
    expect(r.row!.operatorNote).toBe('updated note');
  });
});
