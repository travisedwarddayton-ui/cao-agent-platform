// Tests for the Bakery → Uber agent — registration + tool wiring + tool
// handlers. Verifies that the agent is discoverable by name, has the
// expected tool set, and that each of the three new tool handlers reads
// from Mongo with the right shape.

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock Mongo BEFORE importing the audit-store + tools.
const mockUberFind   = vi.fn();
const mockMappingFind = vi.fn();
const mockDiffAgg    = vi.fn();

vi.mock('../src/db/mongo.js', () => ({
  getDb: async () => ({
    collection: (name: string) => {
      if (name === 'uber_reconciliation_events') return { find: mockUberFind,    aggregate: () => ({ toArray: async () => mockDiffAgg() }) };
      if (name === 'cao_store_mapping')          return { find: mockMappingFind, createIndex: vi.fn() };
      return { find: vi.fn(() => ({ toArray: async () => [] })), createIndex: vi.fn(), countDocuments: async () => 0, insertOne: vi.fn(), updateOne: vi.fn() };
    },
  }),
}));

import { bakeryUberAgent, ALL_AGENTS } from '../src/agents/index.js';
import { AGENT_TOOLS, UBER_TOOLS, executeTool } from '../src/agents/tools.js';

describe('bakery-uber — registration', () => {
  it('is exported and registered under its canonical name', () => {
    expect(bakeryUberAgent.name).toBe('bakery-uber');
    expect(bakeryUberAgent.model).toBe('claude-haiku-4-5');
    expect(bakeryUberAgent.temperature).toBe(0.2);
    expect(ALL_AGENTS['bakery-uber']).toBe(bakeryUberAgent);
  });

  it('has the expected tool set', () => {
    const tools = AGENT_TOOLS['bakery-uber'];
    expect(tools).toBeDefined();
    const names = new Set(tools.map(t => t.name));
    // The three Uber-specific tools must be present.
    expect(names.has('search_uber_reconciliations')).toBe(true);
    expect(names.has('get_uber_location_mapping')).toBe(true);
    expect(names.has('get_uber_diff_distribution')).toBe(true);
    // Plus the shared analytics tools (FRESHNESS/QUALITY/MEMORY/R365/RECON).
    expect(names.has('get_data_freshness')).toBe(true);
    expect(names.has('get_reconciliation')).toBe(true);
  });

  it('UBER_TOOLS is exported with the three expected tool schemas', () => {
    expect(UBER_TOOLS).toHaveLength(3);
    const names = UBER_TOOLS.map(t => t.name).sort();
    expect(names).toEqual(['get_uber_diff_distribution', 'get_uber_location_mapping', 'search_uber_reconciliations']);
  });
});

describe('search_uber_reconciliations — handler', () => {
  beforeEach(() => {
    mockUberFind.mockReset();
  });

  it('returns the projected fields the agent expects', async () => {
    mockUberFind.mockReturnValue({
      toArray: async () => [{
        _id: 'run-1',
        locationCode:      '21 - Quail Roost',
        payPeriodStart:    '2026-05-04',
        payPeriodEnd:      '2026-05-10',
        status:            'approved',
        outcome:           'approved',
        reasonCode:        null,
        reason:            null,
        attemptNumber:     1,
        uberTransactionId: 'A8F7NHKPOD8TQ5Y',
        mappedLinesTotal:  -1051.81,
        residualAmount:    -1.88,
        residualAccountId: '44500 - Ubereats /Diff',
        r365Bd:            { bdNumber: 'BD072305', status: 'Approved' },
        uberPayout:        { totalPayout: 1718.87, settlementDate: '2026-05-12' },
        startedAt:         new Date('2026-05-12T13:00:00Z'),
        completedAt:       new Date('2026-05-12T13:00:30Z'),
        source:            'cron',
      }],
    });

    const result = await executeTool('search_uber_reconciliations', {
      location: 'Quail Roost',
      status:   'approved',
      limit:    10,
    });

    expect(mockUberFind).toHaveBeenCalledOnce();
    const call = mockUberFind.mock.calls[0];
    expect(call[0].locationCode).toMatchObject({ $regex: 'Quail Roost', $options: 'i' });
    expect(call[0].status).toBe('approved');
    expect(call[1].limit).toBe(10);

    expect(result.count).toBe(1);
    expect(result.results[0]).toMatchObject({
      runId:             'run-1',
      locationCode:      '21 - Quail Roost',
      payPeriod:         '2026-05-04..2026-05-10',
      status:            'approved',
      uberTransactionId: 'A8F7NHKPOD8TQ5Y',
      mappedLinesTotal:  -1051.81,
      residualAmount:    -1.88,
      bdNumber:          'BD072305',
      bdStatus:          'Approved',
      uberTotalPayout:   1718.87,
      settlementDate:    '2026-05-12',
    });
  });

  it('clamps limit to [1, 500]', async () => {
    mockUberFind.mockReturnValue({ toArray: async () => [] });
    await executeTool('search_uber_reconciliations', { limit: 99999 });
    expect(mockUberFind.mock.calls[0][1].limit).toBe(500);

    await executeTool('search_uber_reconciliations', { limit: -5 });
    expect(mockUberFind.mock.calls[1][1].limit).toBe(1);
  });
});

describe('get_uber_location_mapping — handler', () => {
  beforeEach(() => {
    mockMappingFind.mockReset();
  });

  it('returns mapped rows with the expected shape', async () => {
    mockMappingFind.mockReturnValue({
      toArray: async () => [{
        locationCode:        '21 - Quail Roost',
        uemStoreName:        'CAO Bakery & Cafe (Quail Roost)',
        r365Location:        '21 - Quail Roost',
        r365CheckingAccount: '14033 - Quail Roost -1813',
        lastVerifiedAt:      new Date('2026-05-01'),
      }],
    });
    const result = await executeTool('get_uber_location_mapping', {});
    expect(result.count).toBe(1);
    expect(result.results[0].uemStoreName).toBe('CAO Bakery & Cafe (Quail Roost)');
    expect(result.note).toBeUndefined();
  });

  it('surfaces a note when no mappings exist (operator must seed first)', async () => {
    mockMappingFind.mockReturnValue({ toArray: async () => [] });
    const result = await executeTool('get_uber_location_mapping', {});
    expect(result.count).toBe(0);
    expect(result.note).toMatch(/operator must seed/i);
  });
});

describe('get_uber_diff_distribution — handler', () => {
  beforeEach(() => {
    mockDiffAgg.mockReset();
  });

  it('runs the aggregation with a default 90-day window when sinceIso omitted', async () => {
    mockDiffAgg.mockResolvedValue([
      { locationCode: '21 - Quail Roost', n: 4, mean: -1.88, max: 2.10 },
    ]);
    const result = await executeTool('get_uber_diff_distribution', {});
    const since = new Date(result.sinceIso).getTime();
    const ninetyDaysAgo = Date.now() - 90 * 24 * 60 * 60 * 1000;
    expect(Math.abs(since - ninetyDaysAgo)).toBeLessThan(2_000);  // within 2s
    expect(result.count).toBe(1);
    expect(result.results[0]).toMatchObject({ locationCode: '21 - Quail Roost', n: 4 });
    expect(result.interpretation).toMatch(/early-warning|trending/);
  });

  it('surfaces a no-data interpretation when the aggregation is empty', async () => {
    mockDiffAgg.mockResolvedValue([]);
    const result = await executeTool('get_uber_diff_distribution', { sinceIso: '2026-01-01' });
    expect(result.count).toBe(0);
    expect(result.interpretation).toMatch(/No approved Uber reconciliations/i);
  });
});
