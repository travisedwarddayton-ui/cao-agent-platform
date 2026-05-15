// CSV ingest LangGraph tests.
//
// Two concerns covered here:
//   1. The happy-path graph wiring — a valid CSV produces parsed groups,
//      ledger upserts, preview rows, and an 'ingested' outcome.
//   2. The two idempotency layers:
//        a) file-level: SHA-256 hash short-circuits when the exact same
//           bytes were already successfully ingested.
//        b) row-level: rows already in state='approved' are NOT overwritten
//           by a subsequent ingest; the count surfaces in previewsPreservedApproved.
//
// Every external module is mocked. The graph runs purely in memory; tests
// stay deterministic + fast.

import { describe, it, expect, beforeEach, vi } from 'vitest';

// ─── Mocks ──────────────────────────────────────────────────────────────

vi.mock('../src/reconciliation/uber-store-mapping.js', () => ({
  lookupStoreTriple: vi.fn(),
  upsertStoreTriple: vi.fn(),
  // Real impl — the ingest graph uses this to map CSV shop names to canonical
  // R365 codes. Test fixtures all use "Quail Roost" / "Hollywood" which the
  // real fn resolves; for safety we still expose the actual function instead
  // of a mock so test assertions about locationCode work as expected.
  lookupCanonicalCodeForShopName: (shopName: string): string | null | undefined => {
    if (/quail roost/i.test(shopName)) return '21 - Quail Roost';
    if (/hollywood/i.test(shopName))   return '01 - Hollywood';
    return undefined;
  },
}));

vi.mock('../src/reconciliation/uber-ledger.js', () => ({
  ensureLedgerRow:       vi.fn().mockResolvedValue({ _id: 'x', state: 'expected' }),
  saveLedgerPreview:     vi.fn().mockResolvedValue(undefined),
  promoteExpiredToReady: vi.fn().mockResolvedValue(0),
  getLedgerRow:          vi.fn().mockResolvedValue(null),
}));

vi.mock('../src/reconciliation/uber-csv-ingest-audit.js', () => ({
  hashCsvContent:        (csv: string) => 'mock-hash-' + csv.length,
  getPriorCsvIngest:     vi.fn().mockResolvedValue(null),
  recordCsvIngest:       vi.fn().mockResolvedValue(undefined),
}));

// Stub out the route-level helper the graph late-imports so we don't
// drag in Express + Mongo wiring.
vi.mock('../src/reconciliation/uber-routes.js', () => ({
  triggerPreviewAllReady: vi.fn().mockResolvedValue({ started: 0, alreadyRunning: false }),
}));

import { runUberCsvIngestGraph } from '../src/reconciliation/uber-csv-ingest-graph.js';
import { lookupStoreTriple, upsertStoreTriple } from '../src/reconciliation/uber-store-mapping.js';
import {
  ensureLedgerRow,
  saveLedgerPreview,
  getLedgerRow,
} from '../src/reconciliation/uber-ledger.js';
import {
  getPriorCsvIngest,
  recordCsvIngest,
} from '../src/reconciliation/uber-csv-ingest-audit.js';
import { triggerPreviewAllReady } from '../src/reconciliation/uber-routes.js';

// ─── Fixture builders ───────────────────────────────────────────────────

const HEADER = [
  'Shop name', 'Shop ID', 'Order ID', 'Workflow ID', 'Item name', 'Item priced by',
  'Unit sold by', 'Estimated average weight', 'Requested weight', 'Final weight',
  'Requested count', 'Final count', 'Requested quantity', 'Final quantity', 'Unit price',
  'External ID ', 'Dining mode', 'Payment Mode', 'Order channel', 'Order status',
  'Order date', 'Order confirmed time', 'Customer Uber Membership Status',
  'Sales (excl. tax)', 'Tax on sales', 'Sales (incl. tax)',
  'Order error adjustments', 'Tax on order error adjustments', 'Order error adjustments (incl. tax)',
  'Price adjustments (excl. tax)', 'Tax on price adjustments',
  'Offers on items (incl. tax)', 'Tax on offers on items',
  'Delivery offer redemptions (incl. tax)', 'Tax on delivery offer redemptions',
  'Offer Redemption Fee', 'Bag fee', 'Marketing adjustment',
  'Total sales after adjustments (incl. tax)',
  'Marketplace Fee', 'Marketplace fee %', 'Tax on Marketplace Fee',
  'Delivery network fee', 'Tax on delivery network fee', 'Order processing fee',
  'Delivery Fee', 'Tax on delivery fee', 'Tips', 'Capital payments',
  'Container Deposit Fee', 'Other payments description', 'Other payments',
  'Marketplace facilitator tax adjustment', 'Marketplace facilitator tax',
  'Backup withholding tax', 'Total payout ', 'Payout date',
  'Markup Amount', 'Markup Tax', 'Retailer Loyalty ID', 'Payout reference ID',
].join(',');

function row(overrides: Record<string, string | number> = {}): string {
  const defaults: Record<string, string | number> = {
    'Shop name':                              'CAO Bakery & Cafe (Quail Roost)',
    'Order ID':                               '#TEST',
    'Workflow ID':                            'workflow-test-uuid',
    'Order date':                             '11/05/2026',
    'Sales (excl. tax)':                      18.69,
    'Tax on sales':                           1.31,
    'Sales (incl. tax)':                      20.00,
    'Marketplace Fee':                        -5.23,
    'Marketplace facilitator tax':            -1.31,
    'Total payout ':                          13.46,
    'Payout date':                            '14/05/2026',
    ...overrides,
  };
  return HEADER.split(',').map(col => {
    const v = defaults[col];
    return v === undefined ? '' : String(v);
  }).join(',');
}

function csv(rows: string[]): string {
  return `﻿${HEADER}\n${rows.join('\n')}\n`;
}

// ─── Tests ──────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.mocked(lookupStoreTriple).mockReset().mockResolvedValue({
    status: 'fresh',
    triple: {
      uemStoreId:          'quail-roost-uem-id',
      uemStoreName:        'CAO Bakery & Cafe (Quail Roost)',
      r365Location:        '21 - Quail Roost',
      r365CheckingAccount: '14033 - Quail Roost -1813',
      lastVerifiedAt:      new Date('2026-05-01'),
    },
  });
  vi.mocked(upsertStoreTriple).mockReset().mockResolvedValue(undefined);
  vi.mocked(ensureLedgerRow).mockReset().mockResolvedValue({ _id: 'x', state: 'expected' } as any);
  vi.mocked(saveLedgerPreview).mockReset().mockResolvedValue(undefined);
  vi.mocked(getLedgerRow).mockReset().mockResolvedValue(null);
  vi.mocked(getPriorCsvIngest).mockReset().mockResolvedValue(null);
  vi.mocked(recordCsvIngest).mockReset().mockResolvedValue(undefined);
  vi.mocked(triggerPreviewAllReady).mockReset().mockResolvedValue({ started: 0, alreadyRunning: false } as any);
});

describe('runUberCsvIngestGraph — happy path', () => {
  it('ingests a single-order CSV end-to-end', async () => {
    const r = await runUberCsvIngestGraph({ csv: csv([row()]), fireReconciliation: true });

    expect(r.outcome).toBe('ingested');
    expect(r.reasonCode).toBeNull();
    expect(r.ordersInFile).toBe(1);
    expect(r.shopNamesDiscovered).toContain('CAO Bakery & Cafe (Quail Roost)');
    expect(r.ledgerRowsUpserted).toBe(1);
    expect(r.previewsSaved).toBe(1);
    expect(r.previewsPreservedApproved).toBe(0);
    expect(r.reconciliationFired).toBe(true);

    expect(ensureLedgerRow).toHaveBeenCalledTimes(1);
    expect(saveLedgerPreview).toHaveBeenCalledTimes(1);
    expect(triggerPreviewAllReady).toHaveBeenCalledTimes(1);
    expect(recordCsvIngest).toHaveBeenCalledTimes(1);
    expect(recordCsvIngest).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'ingested',
    }));
  });

  it('emits NodeEvents for every node', async () => {
    const events: any[] = [];
    await runUberCsvIngestGraph({
      csv:                 csv([row()]),
      fireReconciliation:  true,
      onNodeEvent:         e => events.push(e),
    });
    const nodes = new Set(events.map(e => e.nodeId));
    for (const n of ['dedupe_check', 'parse_csv', 'gate_no_data', 'auto_seed_mappings',
                     'upsert_ledger_rows', 'save_previews', 'fire_preview_all_ready',
                     'complete_audit']) {
      expect(nodes.has(n)).toBe(true);
    }
  });

  it('refuses a non-UEM CSV up front (no DB writes, no parse)', async () => {
    const wrong = `Name,Email,Status\nAlice,a@x,active\nBob,b@y,active\n`;
    const r = await runUberCsvIngestGraph({ csv: wrong, fireReconciliation: false });
    expect(r.outcome).toBe('refused');
    expect(r.reasonCode).toBe('csv_wrong_columns');
    expect(r.reason).toMatch(/Not a UEM payout export/);
    expect(ensureLedgerRow).not.toHaveBeenCalled();
    expect(saveLedgerPreview).not.toHaveBeenCalled();
  });

  it('refuses a UEM-looking but wrong report (e.g. inaccurate-orders)', async () => {
    // Approximation of the inaccurate-orders header: has Shop name + Order ID
    // but lacks the payout-specific fee/tax columns.
    const inaccurate = `Shop name,Order ID,Workflow ID,Order date,Customer name,Issue type,Refund amount\n` +
                       `CAO Bakery & Cafe (Quail Roost),#X,uuid,11/05/2026,Test,Missing items,5.00\n`;
    const r = await runUberCsvIngestGraph({ csv: inaccurate, fireReconciliation: false });
    expect(r.outcome).toBe('refused');
    expect(r.reasonCode).toBe('csv_wrong_columns');
    expect(ensureLedgerRow).not.toHaveBeenCalled();
  });

  it('refuses an empty CSV (no order-summary rows)', async () => {
    const r = await runUberCsvIngestGraph({ csv: csv([]), fireReconciliation: false });
    expect(r.outcome).toBe('refused');
    expect(r.reasonCode).toBe('csv_empty');
    // No ledger or preview side-effects on a refused ingest.
    expect(ensureLedgerRow).not.toHaveBeenCalled();
    expect(saveLedgerPreview).not.toHaveBeenCalled();
    // Audit row still written for observability.
    expect(recordCsvIngest).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'refused',
    }));
  });

  it('refuses a CSV over 15 MB', async () => {
    const huge = 'a'.repeat(16 * 1024 * 1024);
    const r = await runUberCsvIngestGraph({ csv: huge, fireReconciliation: false });
    expect(r.outcome).toBe('refused');
    expect(r.reasonCode).toBe('csv_too_large');
  });
});

describe('runUberCsvIngestGraph — file-level idempotency', () => {
  it('short-circuits when the same hash was already ingested', async () => {
    const firstSeenAt = new Date('2026-05-14T12:00:00Z');
    vi.mocked(getPriorCsvIngest).mockResolvedValueOnce({
      hash:         'mock-hash-foo',
      firstSeenAt,
      attemptCount: 1,
      firstOutcome: 'ingested',
      firstResult: {
        runId:                'original-run-id',
        ordersInFile:         42,
        shopNamesDiscovered:  ['CAO Bakery & Cafe (Quail Roost)'],
        shopNamesAutoMapped:  [],
        previewsSaved:        3,
        ledgerRowsUpserted:   3,
        dateRange:            { earliestISO: '2026-05-11', latestISO: '2026-05-15' },
      },
    });

    const r = await runUberCsvIngestGraph({ csv: csv([row()]), fireReconciliation: false });

    expect(r.outcome).toBe('duplicate');
    expect(r.reasonCode).toBe('csv_already_ingested');
    expect(r.duplicateOf).toBeDefined();
    expect(r.duplicateOf!.firstSeenAt).toBe(firstSeenAt.toISOString());
    expect(r.duplicateOf!.attemptCount).toBe(2); // attemptCount + 1 for this attempt
    expect(r.duplicateOf!.originalRunId).toBe('original-run-id');

    // None of the downstream nodes ran.
    expect(ensureLedgerRow).not.toHaveBeenCalled();
    expect(saveLedgerPreview).not.toHaveBeenCalled();
    expect(triggerPreviewAllReady).not.toHaveBeenCalled();

    // Audit still records the duplicate attempt (treated as 'ingested'
    // for $inc semantics — first-write wins on firstOutcome).
    expect(recordCsvIngest).toHaveBeenCalledTimes(1);
  });

  it('re-runs the pipeline if the prior outcome was failed', async () => {
    vi.mocked(getPriorCsvIngest).mockResolvedValueOnce({
      hash:         'mock-hash-foo',
      firstSeenAt:  new Date('2026-05-14T12:00:00Z'),
      attemptCount: 1,
      firstOutcome: 'failed',     // ← retry, not short-circuit
      firstResult:  null,
    });

    const r = await runUberCsvIngestGraph({ csv: csv([row()]), fireReconciliation: false });
    expect(r.outcome).toBe('ingested');
    expect(ensureLedgerRow).toHaveBeenCalledTimes(1);
  });
});

describe('runUberCsvIngestGraph — row-level idempotency (approved preservation)', () => {
  it('skips saveLedgerPreview for rows already in state=approved', async () => {
    // Two distinct (shop, period) groups — one approved, one fresh.
    const twoLocations = csv([
      row({ 'Shop name': 'CAO Bakery & Cafe (Quail Roost)' }),
      row({ 'Shop name': 'CAO Bakery & Cafe (Hollywood)' }),
    ]);

    // First lookupStoreTriple call answers for Quail Roost (already approved),
    // second for Hollywood (fresh). getLedgerRow mirrors that order — but
    // savePreviews iterates groups, so use mockImplementation that decides
    // by argument.
    vi.mocked(getLedgerRow).mockImplementation(async (locationCode: string) => {
      if (locationCode.includes('Quail Roost')) {
        return { _id: 'a', state: 'approved', locationCode, payPeriodStart: '2026-05-11' } as any;
      }
      return null;
    });

    const r = await runUberCsvIngestGraph({ csv: twoLocations, fireReconciliation: false });

    expect(r.outcome).toBe('ingested');
    expect(r.ledgerRowsUpserted).toBe(2);                 // both rows ensured
    expect(r.previewsSaved).toBe(1);                       // only Hollywood
    expect(r.previewsPreservedApproved).toBe(1);          // Quail Roost preserved
    expect(saveLedgerPreview).toHaveBeenCalledTimes(1);
  });
});
