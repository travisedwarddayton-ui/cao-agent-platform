// Tests for the R365 BD cache helpers. Mongo-touching paths use a
// vi.mock for the db module so the helpers run in-memory.

import { describe, it, expect, beforeEach, vi } from 'vitest';

// In-memory backing store for the mocked Mongo collection.
let store: Map<string, any>;
const findOne = vi.fn(async (q: any) => store.get(q._id) ?? null);
const updateOne = vi.fn(async (q: any, mut: any, _opts: any) => {
  const existing = store.get(q._id) ?? { _id: q._id };
  Object.assign(existing, mut.$set ?? {});
  store.set(q._id, existing);
  return { upsertedCount: 1 };
});
const deleteOne = vi.fn(async (q: any) => {
  const had = store.delete(q._id);
  return { deletedCount: had ? 1 : 0 };
});

vi.mock('../src/db/mongo.js', () => ({
  getDb: vi.fn().mockResolvedValue({
    collection: () => ({ findOne, updateOne, deleteOne }),
  }),
}));

import {
  readR365BdCache,
  writeR365BdCache,
  findExistingBdForPeriod,
  invalidateR365BdCache,
  enrichRowsWithExistingBd,
  R365_BD_CACHE_TTL_MS,
} from '../src/reconciliation/uber-r365-bd-cache.js';

beforeEach(() => {
  store = new Map();
  findOne.mockClear();
  updateOne.mockClear();
  deleteOne.mockClear();
});

const FIXTURE_BD = {
  bdNumber:        'BD072305',
  locationCode:    '21 - Quail Roost',
  settlementDate:  '2026-05-12',
  depositTotal:    1718.87,
  checkingAccount: '14033 - Quail Roost -1813',
  status:          'Approved' as const,
  observedAt:      new Date('2026-05-15T12:00:00Z'),
};

describe('uber-r365-bd-cache', () => {
  it('returns null when no cache document exists', async () => {
    expect(await readR365BdCache()).toBeNull();
  });

  it('writes a cache document then reads it back', async () => {
    await writeR365BdCache({ bds: [FIXTURE_BD] });
    const snap = await readR365BdCache();
    expect(snap).not.toBeNull();
    expect(snap!.bds).toHaveLength(1);
    expect(snap!.bds[0].bdNumber).toBe('BD072305');
    expect(snap!.fresh).toBe(true);
  });

  it('fresh=false when the cache is older than TTL', async () => {
    await writeR365BdCache({ bds: [FIXTURE_BD] });
    // Mutate scannedAt directly to simulate age.
    const doc = store.get('current');
    doc.scannedAt = new Date(Date.now() - R365_BD_CACHE_TTL_MS - 5_000);
    const snap = await readR365BdCache();
    expect(snap!.fresh).toBe(false);
    expect(snap!.ageMs).toBeGreaterThan(R365_BD_CACHE_TTL_MS);
  });

  it('findExistingBdForPeriod matches exact (locationCode, settlementDate)', async () => {
    await writeR365BdCache({ bds: [FIXTURE_BD] });
    const hit = await findExistingBdForPeriod('21 - Quail Roost', '2026-05-12');
    expect(hit?.bdNumber).toBe('BD072305');
  });

  it('findExistingBdForPeriod returns null when locationCode differs', async () => {
    await writeR365BdCache({ bds: [FIXTURE_BD] });
    expect(await findExistingBdForPeriod('01 - Hollywood', '2026-05-12')).toBeNull();
  });

  it('findExistingBdForPeriod returns null when settlementDate differs', async () => {
    await writeR365BdCache({ bds: [FIXTURE_BD] });
    expect(await findExistingBdForPeriod('21 - Quail Roost', '2026-05-19')).toBeNull();
  });

  it('findExistingBdForPeriod returns null when cache is missing', async () => {
    expect(await findExistingBdForPeriod('21 - Quail Roost', '2026-05-12')).toBeNull();
  });

  it('invalidateR365BdCache deletes the doc', async () => {
    await writeR365BdCache({ bds: [FIXTURE_BD] });
    expect(await readR365BdCache()).not.toBeNull();
    await invalidateR365BdCache();
    expect(await readR365BdCache()).toBeNull();
  });

  it('enrichRowsWithExistingBd attaches existing BD info per row', async () => {
    await writeR365BdCache({ bds: [FIXTURE_BD] });
    const rows = [
      { locationCode: '21 - Quail Roost', expectedSettlementDate: '2026-05-12', other: 'a' },
      { locationCode: '01 - Hollywood',   expectedSettlementDate: '2026-05-12', other: 'b' },
      { locationCode: '21 - Quail Roost', expectedSettlementDate: '2026-05-19', other: 'c' },
      { locationCode: '21 - Quail Roost', expectedSettlementDate: null,         other: 'd' },
    ];
    const enriched = await enrichRowsWithExistingBd(rows);
    expect(enriched[0].existingBdInR365?.bdNumber).toBe('BD072305');
    expect(enriched[1].existingBdInR365).toBeNull();
    expect(enriched[2].existingBdInR365).toBeNull();
    expect(enriched[3].existingBdInR365).toBeNull();
    // Pass-through of original fields.
    expect(enriched[0].other).toBe('a');
  });
});
