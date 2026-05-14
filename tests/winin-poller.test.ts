// Winin poller — sweep contract, single-flight, skip behaviors.
//
// The poller is the autonomous driver around runDepositIngestGraph. It must:
//   • Skip cleanly with `no_source`  when no deposit inbox is connected.
//   • Skip cleanly with `no_token`   when OAuth grant is missing/revoked.
//   • Skip cleanly with `no_source`  when the source's account row was deleted
//     out from under it (defensive: connect-then-delete race).
//   • Never throw — always resolve to a SweepResult so setInterval keeps ticking.
//   • Aggregate per-email outcomes from the deposit-ingest graph.
//   • Reflect "another sweep already running" as `previous_in_flight` so two
//     overlapping ticks don't double-process the same emails.
//
// Mocks are scoped at the module-boundary level: we mock the four data
// sources + the graph, then exercise the pure sweep function. The graph itself
// has its own test file (winin-deposit-ingest-graph.test.ts).

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/winin/user_config.js',          () => ({ getWininDepositSource:  vi.fn() }));
vi.mock('../src/winin/emails.js',               () => ({ fetchWorkerDepositEmails: vi.fn(), markGmailMessageRead: vi.fn() }));
vi.mock('../src/email/oauth.js',                () => ({ hasToken:                vi.fn() }));
vi.mock('../src/db/mongo.js',                   () => ({ getUserAccountsMongo:    vi.fn() }));
vi.mock('../src/winin/deposit-ingest-graph.js', () => ({ runDepositIngestGraph:   vi.fn() }));

import { runDepositIngestSweepOnce } from '../src/winin/poller.js';
import { getWininDepositSource }     from '../src/winin/user_config.js';
import { fetchWorkerDepositEmails }  from '../src/winin/emails.js';
import { hasToken }                  from '../src/email/oauth.js';
import { getUserAccountsMongo }      from '../src/db/mongo.js';
import { runDepositIngestGraph }     from '../src/winin/deposit-ingest-graph.js';

beforeEach(() => {
  vi.mocked(getWininDepositSource).mockReset();
  vi.mocked(fetchWorkerDepositEmails).mockReset();
  vi.mocked(hasToken).mockReset();
  vi.mocked(getUserAccountsMongo).mockReset();
  vi.mocked(runDepositIngestGraph).mockReset();
});

// ─── Skips ───────────────────────────────────────────────────────────────────

describe('runDepositIngestSweepOnce — skips', () => {
  it('skips with no_source when no deposit inbox is configured', async () => {
    vi.mocked(getWininDepositSource).mockResolvedValue(null);

    const r = await runDepositIngestSweepOnce();

    expect(r.skipped).toBe('no_source');
    expect(r.fetched).toBe(0);
    expect(r.errorMessage).toBeNull();
    expect(hasToken).not.toHaveBeenCalled();           // didn't probe downstream
    expect(fetchWorkerDepositEmails).not.toHaveBeenCalled();
    expect(runDepositIngestGraph).not.toHaveBeenCalled();
  });

  it('skips with no_token when OAuth grant is missing/revoked', async () => {
    vi.mocked(getWininDepositSource).mockResolvedValue({ userId: 'u1', accountId: 'acc1' } as any);
    vi.mocked(hasToken).mockResolvedValue(false);

    const r = await runDepositIngestSweepOnce();

    expect(r.skipped).toBe('no_token');
    expect(r.fetched).toBe(0);
    expect(fetchWorkerDepositEmails).not.toHaveBeenCalled();
  });

  it('skips with no_source when the configured account no longer exists in the user_accounts list', async () => {
    vi.mocked(getWininDepositSource).mockResolvedValue({ userId: 'u1', accountId: 'acc1' } as any);
    vi.mocked(hasToken).mockResolvedValue(true);
    vi.mocked(getUserAccountsMongo).mockResolvedValue([
      { _id: 'a-different-account', address: 'x@y.z', label: '', businessLine: 'sportsbook', provider: 'gmail', active: true } as any,
    ]);

    const r = await runDepositIngestSweepOnce();

    expect(r.skipped).toBe('no_source');
    expect(r.errorMessage).toMatch(/acc1 no longer registered/);
  });
});

// ─── Happy path: graph-outcome aggregation ───────────────────────────────────

describe('runDepositIngestSweepOnce — happy path', () => {
  beforeEach(() => {
    vi.mocked(getWininDepositSource).mockResolvedValue({ userId: 'u1', accountId: 'acc1' } as any);
    vi.mocked(hasToken).mockResolvedValue(true);
    vi.mocked(getUserAccountsMongo).mockResolvedValue([
      { _id: 'acc1', address: 'accounting@wininpr.com', label: 'Winin', businessLine: 'sportsbook', provider: 'gmail', active: true } as any,
    ]);
  });

  it('returns zero counts when the inbox has no unread deposit emails', async () => {
    vi.mocked(fetchWorkerDepositEmails).mockResolvedValue([]);

    const r = await runDepositIngestSweepOnce();

    expect(r.skipped).toBeNull();
    expect(r.errorMessage).toBeNull();
    expect(r.fetched).toBe(0);
    expect(r.byOutcome).toEqual({
      created: 0, updated: 0, saved_unread: 0, quarantined: 0,
      parse_failed: 0, duplicate: 0, submit_failed: 0, refund_recognized: 0,
    });
    expect(runDepositIngestGraph).not.toHaveBeenCalled();
  });

  it('runs the deposit-ingest graph once per email and aggregates outcomes by type', async () => {
    vi.mocked(fetchWorkerDepositEmails).mockResolvedValue([
      { id: 'm1', from: 'a@b.c', subject: 's1', body: '', receivedAt: '2026-05-13T10:00:00-04:00' },
      { id: 'm2', from: 'a@b.c', subject: 's2', body: '', receivedAt: '2026-05-13T10:01:00-04:00' },
      { id: 'm3', from: 'a@b.c', subject: 's3', body: '', receivedAt: '2026-05-13T10:02:00-04:00' },
      { id: 'm4', from: 'a@b.c', subject: 's4', body: '', receivedAt: '2026-05-13T10:03:00-04:00' },
      { id: 'm5', from: 'a@b.c', subject: 's5', body: '', receivedAt: '2026-05-13T10:04:00-04:00' },
    ] as any);

    vi.mocked(runDepositIngestGraph)
      .mockResolvedValueOnce({ outcome: 'created',      reason: '' } as any)
      .mockResolvedValueOnce({ outcome: 'created',      reason: '' } as any)
      .mockResolvedValueOnce({ outcome: 'updated',      reason: '' } as any)
      .mockResolvedValueOnce({ outcome: 'quarantined',  reason: '' } as any)
      .mockResolvedValueOnce({ outcome: 'duplicate',    reason: '' } as any);

    const r = await runDepositIngestSweepOnce();

    expect(r.skipped).toBeNull();
    expect(r.errorMessage).toBeNull();
    expect(r.fetched).toBe(5);
    expect(r.byOutcome.created).toBe(2);
    expect(r.byOutcome.updated).toBe(1);
    expect(r.byOutcome.quarantined).toBe(1);
    expect(r.byOutcome.duplicate).toBe(1);
    expect(r.byOutcome.parse_failed).toBe(0);
    expect(r.byOutcome.submit_failed).toBe(0);
    expect(r.byOutcome.saved_unread).toBe(0);
    expect(runDepositIngestGraph).toHaveBeenCalledTimes(5);
  });

  it('respects the configured batch limit by passing it through to fetchWorkerDepositEmails', async () => {
    vi.mocked(fetchWorkerDepositEmails).mockResolvedValue([]);

    await runDepositIngestSweepOnce();

    // The 3rd arg is the batch limit (25 by default, see poller.ts).
    expect(fetchWorkerDepositEmails).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetchWorkerDepositEmails).mock.calls[0][2]).toBe(25);
  });
});

// ─── Resilience: never throws ────────────────────────────────────────────────

describe('runDepositIngestSweepOnce — resilience', () => {
  it('catches an unexpected throw from the email fetcher and reports it in errorMessage (does not bubble)', async () => {
    vi.mocked(getWininDepositSource).mockResolvedValue({ userId: 'u1', accountId: 'acc1' } as any);
    vi.mocked(hasToken).mockResolvedValue(true);
    vi.mocked(getUserAccountsMongo).mockResolvedValue([
      { _id: 'acc1', address: 'a@b.c', label: '', businessLine: 'sportsbook', provider: 'gmail', active: true } as any,
    ]);
    vi.mocked(fetchWorkerDepositEmails).mockRejectedValue(new Error('gmail 503'));

    // The poller's setInterval relies on this contract — sweeps must never
    // reject, or the loop dies silently.
    const r = await runDepositIngestSweepOnce();

    expect(r.skipped).toBeNull();
    expect(r.errorMessage).toMatch(/gmail 503/);
    expect(r.fetched).toBe(0);
  });

  it('catches an unexpected throw from the source lookup itself', async () => {
    vi.mocked(getWininDepositSource).mockRejectedValue(new Error('mongo down'));

    const r = await runDepositIngestSweepOnce();

    expect(r.errorMessage).toMatch(/mongo down/);
    expect(r.fetched).toBe(0);
  });

  it('records startedAt and finishedAt timestamps on every sweep (skip OR ok OR error)', async () => {
    vi.mocked(getWininDepositSource).mockResolvedValue(null);

    const r = await runDepositIngestSweepOnce();

    expect(r.startedAt).toBeTruthy();
    expect(r.finishedAt).toBeTruthy();
    expect(new Date(r.finishedAt).getTime()).toBeGreaterThanOrEqual(new Date(r.startedAt).getTime());
  });
});
