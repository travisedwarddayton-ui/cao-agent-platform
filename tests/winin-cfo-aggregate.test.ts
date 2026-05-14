// CFO dashboard aggregator — unit tests against an in-memory mock collection.
// Asserts the contract the dashboard UI relies on, including SLA percentile
// math and Puerto Rico day-key boundaries.

import { describe, it, expect } from 'vitest';
import { buildCfoDashboard, prDayKey } from '../src/winin/cfo-aggregate.js';

/** Minimal customer-collection mock. buildCfoDashboard now runs an
 *  aggregation pipeline: $unwind transactions → $match by createdAt window →
 *  $replaceRoot → $sort. The mock takes deposit-shaped fixtures (same shape
 *  the tests have always used — that shape IS the post-unwind transaction
 *  shape) and returns them as the pipeline's final output, honoring the
 *  pipeline's createdAt $match cutoff. */
function makeMockCol(docs: any[]) {
  return {
    aggregate: (pipeline: any[]) => ({
      toArray: async () => {
        const matchStage = pipeline.find((s: any) => '$match' in s)?.$match ?? {};
        const since = matchStage['transactions.createdAt']?.$gte as Date | undefined;
        let rows = docs.slice();
        if (since) rows = rows.filter(d => +new Date(d.createdAt) >= +since);
        return rows.sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt));
      },
    }),
  } as any;
}

function deposit(opts: Partial<any> = {}): any {
  const recv = opts.receivedAt ?? new Date('2026-05-13T14:00:00-04:00');
  // executedAt lives on the nested execution result per WininDepositDoc shape.
  // Tests pass `executedAt` as a top-level convenience and we re-wrap here.
  const execAt = opts.executedAt ?? null;
  return {
    _id:          opts._id        ?? `winin-${Math.random().toString(36).slice(2, 9)}`,
    emailFrom:    opts.emailFrom   ?? 'notificaciones@athmovil.com',
    emailSubject: opts.emailSubject ?? 'Pedro Ithier-(787) 503-4109 te pagó $50.00',
    receivedAt:   recv,
    createdAt:    opts.createdAt   ?? recv,
    approvedAt:   opts.approvedAt  ?? null,
    execution:    execAt ? { txId: 't', balanceBefore: 0, balanceAfter: 0, voucherApplied: null, executedAt: execAt, evidenceScreenshot: null } : null,
    status:       opts.status      ?? 'pending',
    extracted:    {
      customerName: opts.customerName ?? 'Pedro Ithier',
      phone:        opts.phone        ?? '7875034109',
      amount:       opts.amount       ?? 50,
      source:       opts.source       ?? 'ATH Movil',
      promoCode:    null,
      isFirstDeposit: false,
      rawMessage:   '',
    },
    wallet:       opts.wallet ?? { phone: '7875034109', customer: 'Pedro Ithier', balance: 10 },
    match:        opts.match ?? { overall: 'match', nameMatch: true, phoneFound: true, notes: null },
  };
}

describe('buildCfoDashboard', () => {
  // Use a fixed "now" so tests aren't time-sensitive.
  const NOW = new Date('2026-05-13T20:00:00-04:00');   // 8 PM Puerto Rico

  it('empty input → zeros everywhere, null SLA, empty queue', async () => {
    const r = await buildCfoDashboard(makeMockCol([]), 30, NOW);

    expect(r.today.received.count).toBe(0);
    expect(r.today.received.totalCents).toBe(0);
    expect(r.today.posted.count).toBe(0);
    expect(r.today.backlog.count).toBe(0);
    expect(r.today.sla.p50Ms).toBeNull();
    expect(r.today.sla.p95Ms).toBeNull();
    expect(r.today.sla.n).toBe(0);
    expect(r.sourceMix).toEqual([]);
    expect(r.trend.length).toBe(30);
    expect(r.trend.every(b => b.count === 0)).toBe(true);
    expect(r.reconciliationQueue).toEqual([]);
    // Tier 2/3 stays null until the Citrix worker fills it.
    expect(r.iwcs.tradingBalanceCents).toBeNull();
    expect(r.pnl.handleCents).toBeNull();
  });

  it('counts today\'s received + posted by PR-local day boundary', async () => {
    const docs = [
      // 7 AM PR today — counts as received-today
      deposit({ createdAt: new Date('2026-05-13T07:00:00-04:00'), receivedAt: new Date('2026-05-13T07:00:00-04:00'),
                executedAt: new Date('2026-05-13T07:35:00-04:00'), status: 'executed', amount: 50 }),
      // 8 PM PR yesterday — does NOT count as received-today (different PR day)
      deposit({ createdAt: new Date('2026-05-12T20:00:00-04:00'), receivedAt: new Date('2026-05-12T20:00:00-04:00'),
                executedAt: new Date('2026-05-12T20:30:00-04:00'), status: 'executed', amount: 100 }),
      // 2 PM PR today, still pending — backlog
      deposit({ createdAt: new Date('2026-05-13T14:00:00-04:00'), receivedAt: new Date('2026-05-13T14:00:00-04:00'),
                status: 'pending', amount: 12 }),
    ];
    const r = await buildCfoDashboard(makeMockCol(docs), 30, NOW);
    expect(r.today.received.count).toBe(2);             // 7am-today + 2pm-today
    expect(r.today.received.totalCents).toBe(50_00 + 12_00);
    expect(r.today.posted.count).toBe(1);               // only the 7am-today one executed today
    expect(r.today.posted.totalCents).toBe(50_00);
    expect(r.today.backlog.count).toBe(1);
    expect(r.today.backlog.totalCents).toBe(12_00);
  });

  it('SLA percentiles use receivedAt → executedAt and ignore non-executed rows', async () => {
    const today = '2026-05-13';
    const recv  = (hhmm: string) => new Date(`${today}T${hhmm}:00-04:00`);
    const docs  = [
      // 10 min SLA
      deposit({ status: 'executed', createdAt: recv('07:00'), receivedAt: recv('07:00'), executedAt: recv('07:10') }),
      // 30 min SLA
      deposit({ status: 'executed', createdAt: recv('08:00'), receivedAt: recv('08:00'), executedAt: recv('08:30') }),
      // 2 hr SLA
      deposit({ status: 'executed', createdAt: recv('09:00'), receivedAt: recv('09:00'), executedAt: recv('11:00') }),
      // pending — must NOT contribute to SLA
      deposit({ status: 'pending',  createdAt: recv('10:00'), receivedAt: recv('10:00') }),
      // failed — must NOT contribute either
      deposit({ status: 'failed',   createdAt: recv('11:00'), receivedAt: recv('11:00'), executedAt: recv('11:10') }),
    ];
    const r = await buildCfoDashboard(makeMockCol(docs), 30, NOW);
    expect(r.today.sla.n).toBe(3);                       // only the 3 executed rows
    expect(r.today.sla.p50Ms).toBe(30 * 60_000);         // median = 30 min
    expect(r.today.sla.maxMs).toBe(120 * 60_000);        // max = 2 hr
    // p95 with n=3 → returns the worst sample
    expect(r.today.sla.p95Ms).toBe(120 * 60_000);
  });

  it('source mix groups by extracted.source, sorted by total $ desc', async () => {
    const docs = [
      deposit({ source: 'ATH Movil', amount: 50 }),
      deposit({ source: 'ATH Movil', amount: 100 }),
      deposit({ source: 'Cash App',  amount: 75 }),
      deposit({ source: 'unknown',   amount: 5 }),
    ];
    const r = await buildCfoDashboard(makeMockCol(docs), 30, NOW);
    expect(r.sourceMix.length).toBe(3);
    expect(r.sourceMix[0]).toEqual({ source: 'ATH Movil', count: 2, totalCents: 150_00 });
    expect(r.sourceMix[1]).toEqual({ source: 'Cash App',  count: 1, totalCents: 75_00 });
    expect(r.sourceMix[2]).toEqual({ source: 'unknown',   count: 1, totalCents: 5_00 });
  });

  it('trend buckets cover every day in the window, oldest first', async () => {
    const r = await buildCfoDashboard(makeMockCol([]), 7, NOW);
    expect(r.trend.length).toBe(7);
    // Ascending by date string
    for (let i = 1; i < r.trend.length; i++) {
      expect(r.trend[i].date >= r.trend[i - 1].date).toBe(true);
    }
    // Last bucket is today (PR local)
    expect(r.trend[r.trend.length - 1].date).toBe(prDayKey(NOW));
  });

  it('reconciliation queue contains only pending rows, capped at 50, oldest first', async () => {
    const docs: any[] = [];
    for (let i = 0; i < 70; i++) {
      docs.push(deposit({
        _id: `p${i}`,
        status: 'pending',
        createdAt: new Date(NOW.getTime() - i * 60_000),
      }));
    }
    // Also throw in some non-pending — must be excluded.
    docs.push(deposit({ _id: 'executed-1', status: 'executed', executedAt: NOW, createdAt: NOW }));
    docs.push(deposit({ _id: 'rejected-1', status: 'rejected', createdAt: NOW }));
    const r = await buildCfoDashboard(makeMockCol(docs), 30, NOW);
    expect(r.reconciliationQueue.length).toBe(50);
    expect(r.reconciliationQueue.every(q => q.status === 'pending')).toBe(true);
    // Oldest first — id 'p69' was created earliest (NOW - 69min)
    expect(r.reconciliationQueue[0].id).toBe('p69');
  });

  it('amount conversion: dollars → cents preserves precision', async () => {
    const docs = [
      deposit({ amount: 5.38 }),
      deposit({ amount: 130.00 }),
      deposit({ amount: 0.99 }),
    ];
    const r = await buildCfoDashboard(makeMockCol(docs), 30, NOW);
    expect(r.sourceMix[0].totalCents).toBe(538 + 13_000 + 99);
  });

  it('a row in the window but not today still contributes to trend + source mix, not to today\'s tiles', async () => {
    const docs = [
      deposit({ createdAt: new Date('2026-05-10T14:00:00-04:00'), amount: 100, source: 'ATH Movil', status: 'pending' }),
    ];
    const r = await buildCfoDashboard(makeMockCol(docs), 30, NOW);
    expect(r.today.received.count).toBe(0);
    expect(r.today.backlog.count).toBe(1);           // pending is pending regardless of day
    expect(r.sourceMix[0].count).toBe(1);
    expect(r.trend.find(b => b.date === '2026-05-10')?.count).toBe(1);
  });
});
