// Ledger seeder tests. Mocks Mongo with in-memory rows for both
// cao_store_mapping and uber_reconciliation_ledger; verifies the seeder
// idempotency + correct cross-product + promotion sweep behaviour.

import { describe, it, expect, vi, beforeEach } from 'vitest';

let mapStore:   Map<string, any>;
let ledgerStore: Map<string, any>;

const mapCol = {
  find: vi.fn((q: any) => ({
    project: () => mapCol.find(q),
    toArray: async () => {
      const out: any[] = [];
      for (const row of mapStore.values()) {
        if (q?.locationCode && row.locationCode !== q.locationCode) continue;
        out.push(row);
      }
      return out;
    },
  })),
  createIndex: vi.fn(async () => 'ok'),
};
// Fix the chained projection form used by the seeder.
mapCol.find = vi.fn((_q: any, _opts?: any) => ({
  toArray: async () => Array.from(mapStore.values()),
}));

const ledgerCol = {
  findOne:   vi.fn(async (q: any) => ledgerStore.get(q._id) ?? null),
  insertOne: vi.fn(async (doc: any) => {
    if (ledgerStore.has(doc._id)) {
      const err: any = new Error('dup');
      err.code = 11000;
      throw err;
    }
    ledgerStore.set(doc._id, structuredClone(doc));
    return { acknowledged: true };
  }),
  findOneAndUpdate: vi.fn(async () => null),
  updateMany: vi.fn(async (filter: any, update: any) => {
    let count = 0;
    for (const row of ledgerStore.values()) {
      if (filter.state && row.state !== filter.state) continue;
      if (filter.expectedSettlementDate?.$lte && row.expectedSettlementDate > filter.expectedSettlementDate.$lte) continue;
      Object.assign(row, update.$set ?? {});
      count += 1;
    }
    return { modifiedCount: count };
  }),
  find: vi.fn((q: any = {}) => {
    const matches = Array.from(ledgerStore.values()).filter(r => {
      if (q.locationCode    && r.locationCode    !== q.locationCode)    return false;
      if (q.payPeriodStart  && r.payPeriodStart  !== q.payPeriodStart)  return false;
      return true;
    });
    return {
      sort:  () => ({ limit: () => ({ toArray: async () => matches }) }),
      limit: () => ({ toArray: async () => matches }),
      toArray: async () => matches,
    };
  }),
  createIndex: vi.fn(async () => 'ok'),
};

vi.mock('../src/db/mongo.js', () => ({
  getDb: async () => ({
    collection: (name: string) => {
      if (name === 'cao_store_mapping')           return mapCol;
      if (name === 'uber_reconciliation_ledger')  return ledgerCol;
      throw new Error(`unexpected collection: ${name}`);
    },
  }),
}));

import { populateUberLedger } from '../src/reconciliation/uber-ledger-seeder.js';

beforeEach(() => {
  mapStore    = new Map();
  ledgerStore = new Map();
});

describe('populateUberLedger', () => {
  it('produces a cross-product of (locations × lookback periods)', async () => {
    mapStore.set('a', { locationCode: '21 - Quail Roost' });
    mapStore.set('b', { locationCode: '01 - Hollywood' });
    const result = await populateUberLedger({
      asOf:          new Date('2026-05-13T12:00:00Z'),  // Wed
      lookbackWeeks: 2,
    });
    expect(result.locations).toHaveLength(2);
    expect(result.periodsCovered).toHaveLength(2);
    // Most recent completed period ends 2026-05-10 (the Sunday before).
    expect(result.periodsCovered[0]).toEqual({
      start: '2026-05-04', end: '2026-05-10', settlement: '2026-05-12',
    });
    expect(result.periodsCovered[1]).toEqual({
      start: '2026-04-27', end: '2026-05-03', settlement: '2026-05-05',
    });
    expect(result.rowsEnsured).toBe(4);     // 2 locations × 2 periods
    expect(ledgerStore.size).toBe(4);
  });

  it('is idempotent — second run inserts zero new rows', async () => {
    mapStore.set('a', { locationCode: '21 - Quail Roost' });
    await populateUberLedger({ asOf: new Date('2026-05-13T12:00:00Z'), lookbackWeeks: 2 });
    const second = await populateUberLedger({ asOf: new Date('2026-05-13T12:00:00Z'), lookbackWeeks: 2 });
    expect(second.rowsEnsured).toBe(0);     // both already existed
    expect(ledgerStore.size).toBe(2);
  });

  it('promotes expected → ready when settlement date has passed', async () => {
    mapStore.set('a', { locationCode: '21 - Quail Roost' });
    // Seed on 5/11 (Mon) — only the 4/27-5/3 period is past settlement (5/5).
    // 5/4-5/10 hasn't settled yet (settlement 5/12).
    const result = await populateUberLedger({
      asOf: new Date('2026-05-11T12:00:00Z'),
      lookbackWeeks: 3,
    });
    expect(result.rowsEnsured).toBe(3);
    // Promotion sweep: 4/27-5/3 (settlement 5/5) ≤ 5/11 → ready. Others stay expected.
    expect(result.rowsPromoted).toBeGreaterThanOrEqual(1);
    const promoted = Array.from(ledgerStore.values()).filter(r => r.state === 'ready');
    const expected = Array.from(ledgerStore.values()).filter(r => r.state === 'expected');
    expect(promoted.length + expected.length).toBe(3);
    expect(promoted.length).toBeGreaterThanOrEqual(1);
  });

  it('scopes to a single location when onlyLocation provided', async () => {
    mapStore.set('a', { locationCode: '21 - Quail Roost' });
    mapStore.set('b', { locationCode: '01 - Hollywood' });
    const result = await populateUberLedger({
      asOf:          new Date('2026-05-13T12:00:00Z'),
      lookbackWeeks: 1,
      onlyLocation:  '21 - Quail Roost',
    });
    // onlyLocation scopes discovery to the single requested location (this is
    // the real Mongo behavior — the old assertion tested the mock ignoring the
    // filter; the Lance refactor applies the scope in JS on both backends).
    expect(result.locations).toEqual(['21 - Quail Roost']);
    // 1 location × 1 period (lookbackWeeks:1) = 1 row ensured.
    expect(result.rowsEnsured).toBe(1);
  });
});
