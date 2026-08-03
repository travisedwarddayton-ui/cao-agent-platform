// Deposit latency: scheduling contract for the poller.
//
// The change under test decides WHEN to look, never WHAT to do with what it
// finds. So these tests are written in two halves:
//
//   1. the win  — the interval is short enough, and a productive sweep is
//                 followed up quickly so a burst drains without paying a full
//                 interval per batch;
//   2. the guard — everything that must NOT have moved: single-flight, the skip
//                 outcomes, and the rule that an unproductive or failed sweep
//                 schedules nothing extra. A fast poller that double-processes,
//                 or that retries a failure in a tight loop, would be worse than
//                 the latency it fixes.
//
// Grounding for the numbers (2026-08-03, 818 timed node execs in
// CAO.winin_process_ledger): live IWCS verify median 22s. Observed end-to-end
// was 7-11 min, so the interval dominated. A sweep with nothing new short-
// circuits on idempotency before any IWCS work.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/winin/user_config.js',          () => ({ getWininDepositSource:  vi.fn() }));
vi.mock('../src/winin/emails.js',               () => ({ fetchWorkerDepositEmails: vi.fn(), markGmailMessageRead: vi.fn() }));
vi.mock('../src/email/oauth.js',                () => ({ hasToken:                vi.fn() }));
vi.mock('../src/db/mongo.js',                   () => ({ getUserAccountsMongo:    vi.fn() }));
vi.mock('../src/winin/deposit-ingest-graph.js', () => ({ runDepositIngestGraph:   vi.fn() }));

import {
  runDepositIngestSweepOnce, startWininPoller, stopWininPoller,
  getWininPollerStatus, sweepCreatedWork,
} from '../src/winin/poller.js';
import { getWininDepositSource }   from '../src/winin/user_config.js';
import { fetchWorkerDepositEmails } from '../src/winin/emails.js';
import { hasToken }                from '../src/email/oauth.js';
import { getUserAccountsMongo }    from '../src/db/mongo.js';
import { runDepositIngestGraph }   from '../src/winin/deposit-ingest-graph.js';

const SOURCE = { _id: 'source', userId: 'u1', accountId: 'acct', address: 'a@b.com', provider: 'gmail' };

function zero() {
  return {
    created: 0, updated: 0, saved_unread: 0, refund_recognized: 0,
    quarantined: 0, parse_failed: 0, duplicate: 0, submit_failed: 0,
  };
}
const result = (over: Partial<ReturnType<typeof zero>> = {}, extra: any = {}) => ({
  fetched: 1, byOutcome: { ...zero(), ...over }, skipped: null, errorMessage: null, ...extra,
});

describe('poller scheduling — the latency win', () => {
  it('polls often enough that tick latency is not the dominant term', () => {
    // 22s of work behind a 180s interval meant most of the wall clock was
    // waiting. Average discovery latency is half the interval.
    const { intervalMs } = getWininPollerStatus();
    expect(intervalMs).toBeLessThanOrEqual(45_000);
    expect(intervalMs / 2 + 22_000).toBeLessThan(180_000);   // fits a 3-min budget with room
  });

  it('a productive sweep schedules a fast follow-up; the interval alone would cost a full tick per batch', () => {
    const { fastFollowupMs, intervalMs } = getWininPollerStatus() as any;
    expect(fastFollowupMs).toBeGreaterThan(0);
    expect(fastFollowupMs).toBeLessThan(intervalMs);
  });

  it('counts every outcome that represents real ingested work', () => {
    for (const k of ['created', 'updated', 'saved_unread', 'refund_recognized'] as const) {
      expect(sweepCreatedWork(result({ [k]: 1 }) as any)).toBe(true);
    }
  });
});

describe('poller scheduling — what must NOT have moved', () => {
  it('does NOT follow up when the sweep ingested nothing (no tight loop on a quiet inbox)', () => {
    expect(sweepCreatedWork(result() as any)).toBe(false);
    expect(sweepCreatedWork(result({ duplicate: 25 }) as any)).toBe(false);
  });

  it('does NOT follow up on outcomes that are refusals, not work', () => {
    // A quarantine or a parse failure is the system declining to act. Retrying
    // those faster just burns the inbox — and quarantined=fetched is the exact
    // signature of the 07-31 wrong-mailbox incident.
    expect(sweepCreatedWork(result({ quarantined: 25 }) as any)).toBe(false);
    expect(sweepCreatedWork(result({ parse_failed: 2 }) as any)).toBe(false);
    expect(sweepCreatedWork(result({ submit_failed: 3 }) as any)).toBe(false);
  });

  it('does NOT follow up after a skip or an error — a faster retry of a broken source is a worse bug', () => {
    expect(sweepCreatedWork(result({}, { skipped: 'no_source' }) as any)).toBe(false);
    expect(sweepCreatedWork(result({}, { skipped: 'no_token' }) as any)).toBe(false);
    expect(sweepCreatedWork(result({}, { errorMessage: 'boom' }) as any)).toBe(false);
    expect(sweepCreatedWork(null)).toBe(false);
  });
});

describe('poller — single-flight still holds at the shorter interval', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (getWininDepositSource as any).mockResolvedValue(SOURCE);
    (hasToken as any).mockResolvedValue(true);
    (getUserAccountsMongo as any).mockResolvedValue([{ _id: 'acct', needsReauth: false }]);
  });
  afterEach(() => stopWininPoller());

  it('PINS where the guard actually is: the exported sweep is UNGUARDED', async () => {
    // Written after this test failed while asserting the opposite. Single-flight
    // lives in `safeSweep` (poller.ts:174), which is what the interval calls and
    // is not exported. `runDepositIngestSweepOnce` is the raw sweep and two
    // concurrent calls DO both run.
    //
    // That matters because POST /api/winin/emails/process-now (server.ts:3018)
    // calls the raw sweep directly, so a "force sweep now" click can run
    // concurrently with a scheduled tick — over the same inbox. Idempotency in
    // the ingest graph is what prevents double-posting there, not the poller.
    // Shortening the interval narrows that window, so this is pinned rather
    // than left to be rediscovered.
    let release: (v: any) => void = () => {};
    (fetchWorkerDepositEmails as any).mockReturnValue(new Promise(r => { release = r; }));

    const a = runDepositIngestSweepOnce();
    const b = runDepositIngestSweepOnce();
    release([]);
    await Promise.all([a, b]);

    expect((fetchWorkerDepositEmails as any).mock.calls.length).toBe(2);   // documents reality
  });

  it('still resolves (never throws) so the interval keeps ticking', async () => {
    (fetchWorkerDepositEmails as any).mockRejectedValue(new Error('gmail down'));
    const r = await runDepositIngestSweepOnce();
    expect(r).toBeDefined();
    expect(r.errorMessage).toBeTruthy();
    expect(sweepCreatedWork(r as any)).toBe(false);   // and schedules no follow-up
  });

  it('startWininPoller is still idempotent', () => {
    startWininPoller();
    startWininPoller();
    expect(getWininPollerStatus().running).toBe(true);
    stopWininPoller();
    expect(getWininPollerStatus().running).toBe(false);
  });

  it('graph invocation is unchanged — one call per fetched email, no re-dispatch', async () => {
    (fetchWorkerDepositEmails as any).mockResolvedValue([
      { id: 'm1', from: 'x', subject: 's', body: 'b', receivedAt: new Date().toISOString() },
      { id: 'm2', from: 'x', subject: 's', body: 'b', receivedAt: new Date().toISOString() },
    ]);
    (runDepositIngestGraph as any).mockResolvedValue({ outcome: 'duplicate' });
    const r = await runDepositIngestSweepOnce();
    expect((runDepositIngestGraph as any).mock.calls.length).toBe(2);
    expect(r.fetched).toBe(2);
  });
});
