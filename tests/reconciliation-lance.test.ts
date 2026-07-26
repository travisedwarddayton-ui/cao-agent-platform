// LanceDB-backend regression tests for the reconciliation subsystem.
//
// Opts into the Lance backend against a throwaway temp directory (the rest of
// the suite runs on Mongo per vitest.config.ts). Focuses on the money-safety
// invariants that Mongo gave us for free and that withRowLock must reproduce:
//   - preview consume-once under concurrency
//   - ledger state-machine optimistic concurrency (stale/illegal/terminal)
//   - R365 dedup on merge-upsert
//   - CSV-ingest first-write-wins read-modify-write

import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { rm } from 'node:fs/promises';

// Must be set before any store function runs. useLance()/getLanceConn() read
// these at call time, so setting them at module top (before the it() blocks) is
// sufficient even though imports are hoisted above these assignments.
const DIR = `/tmp/claude-1000/-home-deathstar/97d6380b-aeec-4cd9-b664-d870fb60749b/scratchpad/vitest_lance_${process.pid}`;
process.env.RECON_STORE = 'lance';
process.env.LAKEHOUSE_LANCE_DIR = DIR;

import { closeLance } from '../src/db/lance.js';
import * as prev from '../src/reconciliation/preview_store.js';
import * as led from '../src/reconciliation/uber-ledger.js';
import * as r365 from '../src/bakery/r365_store.js';
import * as csv from '../src/reconciliation/uber-csv-ingest-audit.js';

beforeAll(async () => { await rm(DIR, { recursive: true, force: true }); });
afterAll(async () => { await closeLance(); await rm(DIR, { recursive: true, force: true }); });

describe('preview consume-once (withRowLock CAS)', () => {
  it('exactly one of two concurrent consumers wins', async () => {
    const id = await prev.createPreview({
      date: '2026-07-20', generatedBy: 'u1', generatedByName: 'U', generatedByEmail: 'u@x',
      locations: [], ttlMinutes: 30,
    });
    const [a, b] = await Promise.all([prev.consumePreview(id, 'u1'), prev.consumePreview(id, 'u2')]);
    expect([a, b].filter(Boolean).length).toBe(1);
    const got = await prev.getPreview(id);
    expect(got?.consumed).toBe(true);
    expect(got?.consumedAt).toBeInstanceOf(Date);
  });

  it('refuses to consume an expired preview', async () => {
    const id = await prev.createPreview({
      date: '2026-07-20', generatedBy: 'u1', generatedByName: 'U', generatedByEmail: 'u@x',
      locations: [], ttlMinutes: -1,
    });
    expect(await prev.consumePreview(id, 'u1')).toBe(false);
    expect(await prev.sweepExpiredPreviews()).toBeGreaterThanOrEqual(1);
  });
});

describe('ledger state machine (optimistic concurrency)', () => {
  const loc = '21 - Quail Roost', pps = '2026-07-13';
  it('enforces legal transitions, stale from-state, and the terminal state', async () => {
    const r1 = await led.ensureLedgerRow({ locationCode: loc, payPeriodStart: pps, payPeriodEnd: '2026-07-19', expectedSettlementDate: '2026-07-21' });
    const r2 = await led.ensureLedgerRow({ locationCode: loc, payPeriodStart: pps, payPeriodEnd: '2026-07-19', expectedSettlementDate: '2026-07-21' });
    expect(r2._id).toBe(r1._id);            // idempotent
    expect(r2.state).toBe('expected');

    expect((await led.transitionLedger({ locationCode: loc, payPeriodStart: pps, fromState: 'ready', toState: 'approved' })).reason).toBe('illegal_transition');
    expect((await led.transitionLedger({ locationCode: loc, payPeriodStart: pps, fromState: 'expected', toState: 'ready' })).ok).toBe(true);
    expect((await led.transitionLedger({ locationCode: loc, payPeriodStart: pps, fromState: 'expected', toState: 'ready' })).reason).toBe('stale_from_state');

    const run = await led.transitionLedger({ locationCode: loc, payPeriodStart: pps, fromState: 'ready', toState: 'running', fields: { bumpAttempt: true } });
    expect(run.row?.attemptCount).toBe(1);
    expect((await led.transitionLedger({ locationCode: loc, payPeriodStart: pps, fromState: 'running', toState: 'approved' })).ok).toBe(true);
    expect((await led.transitionLedger({ locationCode: loc, payPeriodStart: pps, fromState: 'approved', toState: 'ready' })).reason).toBe('illegal_transition');
  });
});

describe('R365 merge-upsert', () => {
  it('dedups on (location, date) keeping the higher netSales', async () => {
    await r365.upsertR365Rows([
      { location: '01 - Hollywood', date: '2026-07-20', netSales: 1000, status: 'In Progress' },
      { location: '01 - Hollywood', date: '2026-07-20', netSales: 1200, status: 'Approved' },
    ]);
    const rows = await r365.getR365ForLocation('01 - Hollywood', '2026-07-01', '2026-07-31');
    expect(rows).toHaveLength(1);
    expect(rows[0].netSales).toBe(1200);
    expect(rows[0].status).toBe('Approved');
  });
});

describe('CSV-ingest audit (first-write-wins RMW)', () => {
  it('increments attemptCount and preserves the first outcome', async () => {
    const h = csv.hashCsvContent('a,b\n1,2\n');
    const result = { runId: 'r1', ordersInFile: 3, shopNamesDiscovered: [], shopNamesAutoMapped: [], previewsSaved: 1, ledgerRowsUpserted: 2, dateRange: { earliestISO: null, latestISO: null } };
    await csv.recordCsvIngest({ hash: h, outcome: 'ingested', result });
    await csv.recordCsvIngest({ hash: h, outcome: 'failed', result: { ...result, runId: 'r2' } });
    const prior = await csv.getPriorCsvIngest(h);
    expect(prior?.attemptCount).toBe(2);
    expect(prior?.firstOutcome).toBe('ingested');
    expect(prior?.firstResult?.runId).toBe('r1');
  });
});
