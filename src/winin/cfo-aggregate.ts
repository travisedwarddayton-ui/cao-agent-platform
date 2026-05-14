// CFO dashboard aggregation — reads winin_customers (the customer-centric
// source of truth, deposits embedded as transactions[]) and produces the
// shape the Sportsbook Finance UI renders.
//
// Pure function on a Mongo collection handle. ~300ms for a 30-day window on
// production volume. Cached implicitly by the dashboard's 10s auto-refresh.
//
// Layered to be honest about source:
//   • DEPOSIT-side metrics (Tier 1) — derived from `winin_customers`,
//     unwinding `transactions[]`. Volume, source mix, SLA, reconciliation
//     queue, trend.
//   • IWCS-side metrics (Tier 2/3) — gated on Citrix worker. Trading
//     balance, hold %, handle, net win. Hooks below; null until the
//     worker writes the corresponding fields.

import type { Collection } from 'mongodb';
import type { WininDepositStatus } from './store.js';
import type { WininCustomerDoc } from './customer-store.js';

// ─── Public output shape ────────────────────────────────────────────────────

export interface CfoSummaryBucket {
  count:       number;
  totalCents:  number;
}

export interface CfoSlaPercentiles {
  /** Milliseconds between `receivedAt` and the transition to `executed`. */
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
  /** Sample size used for the percentiles. */
  n:     number;
}

export interface CfoSourceMixRow {
  source:     string;    // 'ATH-Móvil' | 'Cash App' | 'quarantine' | <unknown>
  count:      number;
  totalCents: number;
}

export interface CfoTrendBucket {
  date:       string;    // YYYY-MM-DD (local, America/Puerto_Rico)
  count:      number;
  totalCents: number;
}

export interface CfoReconciliationRow {
  id:          string;
  source:      string;
  customer:    string;
  phone:       string;
  amountCents: number;
  matchVerdict: string;       // 'match' | 'mismatch' | 'unverified'
  receivedAt:  string;        // ISO
  status:      WininDepositStatus;
}

export interface CfoDashboard {
  asOf:        string;        // ISO timestamp of computation
  windowDays:  number;
  today: {
    received: CfoSummaryBucket;       // any status created today
    posted:   CfoSummaryBucket;       // status === 'executed' today
    backlog:  CfoSummaryBucket;       // status === 'pending' OR 'approved' as of now
    sla:      CfoSlaPercentiles;      // SLA on today's executed rows
  };
  sourceMix:  CfoSourceMixRow[];      // last `windowDays`
  trend:      CfoTrendBucket[];       // last `windowDays`, oldest first
  reconciliationQueue: CfoReconciliationRow[];  // pending only, oldest first, max 50
  // Tier 2/3 stubs — null today, populated when Citrix worker writes the
  // corresponding collections. Shapes are deliberately exposed in the API
  // so the UI can pre-render placeholders without breaking when they fill.
  iwcs: {
    tradingBalanceCents: number | null;     // from winin_iwcs_accounts (TODO)
    promoBalanceCents:   number | null;
    lockedFundsCents:    number | null;
    openAccounts:        number | null;
    suspendedAccounts:   number | null;
  };
  pnl: {
    handleCents:  number | null;            // from winin_pnl_daily (TODO)
    netWinCents:  number | null;
    holdPercent:  number | null;
    payoutCents:  number | null;
  };
}

// ─── Time helpers (Puerto Rico is AST, UTC-04 year-round, no DST) ──────────

/** Day key (YYYY-MM-DD) in America/Puerto_Rico — matches Carlos's local date.
 *  Exported because we use the same convention in tests. */
export function prDayKey(d: Date): string {
  // 'en-CA' produces YYYY-MM-DD natively when given the right options.
  return d.toLocaleDateString('en-CA', { timeZone: 'America/Puerto_Rico', year: 'numeric', month: '2-digit', day: '2-digit' });
}

function todayPrKey(): string {
  return prDayKey(new Date());
}

// Inclusive start-of-day in PR-local time, returned as a UTC Date for Mongo
// queries. Pattern: build a Date in the PR offset and convert back.
function startOfDayPr(dayKey: string): Date {
  // dayKey is YYYY-MM-DD. PR is UTC-04 with no DST.
  return new Date(`${dayKey}T00:00:00-04:00`);
}

// ─── Percentile helper ──────────────────────────────────────────────────────

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

// ─── Aggregator ─────────────────────────────────────────────────────────────

export async function buildCfoDashboard(
  col:        Collection<WininCustomerDoc>,
  windowDays: number = 30,
  now:        Date = new Date(),
): Promise<CfoDashboard> {
  const today    = prDayKey(now);
  const todayStart = startOfDayPr(today);
  const trendStart = new Date(now.getTime() - windowDays * 86_400_000);

  // Aggregation: unwind transactions[] from every customer doc, filter to
  // the window, replace root with the transaction so downstream code sees
  // the same shape it always did (transaction is structurally identical to
  // the legacy WininDepositDoc). For production volume (~50 deposits/day)
  // this is well under 2,000 unwound docs even at 30d — same cost order
  // as the old single-find.
  const rows = await col.aggregate([
    { $unwind: '$transactions' },
    { $match:  { 'transactions.createdAt': { $gte: trendStart } } },
    { $replaceRoot: { newRoot: '$transactions' } },
    { $sort:   { createdAt: 1 } },
  ]).toArray() as any[];

  // ── Today's tiles ─────────────────────────────────────────────────────────
  const receivedToday: CfoSummaryBucket = { count: 0, totalCents: 0 };
  const postedToday:   CfoSummaryBucket = { count: 0, totalCents: 0 };
  const backlog:       CfoSummaryBucket = { count: 0, totalCents: 0 };
  const todaySlaMs: number[] = [];

  // ── Source mix + trend over the whole window ──────────────────────────────
  const sourceMap: Map<string, CfoSourceMixRow> = new Map();
  const trendMap:  Map<string, CfoTrendBucket>  = new Map();
  // Pre-seed every day in window so the sparkline has continuous x-axis.
  for (let i = 0; i < windowDays; i++) {
    const d = new Date(now.getTime() - i * 86_400_000);
    trendMap.set(prDayKey(d), { date: prDayKey(d), count: 0, totalCents: 0 });
  }

  // ── Reconciliation queue (pending only) ──────────────────────────────────
  const queue: CfoReconciliationRow[] = [];

  for (const r of rows) {
    const amt = Math.round(((r.extracted?.amount ?? 0) * 100));   // dollars → cents
    const recvAt   = r.receivedAt instanceof Date ? r.receivedAt : new Date(r.receivedAt as any);
    const createAt = r.createdAt  instanceof Date ? r.createdAt  : new Date(r.createdAt  as any);
    // executedAt lives on the inner execution result (only set after the
    // Citrix worker reports back). Null until then; that's how we know an
    // 'executed' row's actual completion moment vs its createdAt.
    const rawExec = r.execution?.executedAt ?? null;
    const execAt: Date | null = rawExec == null
      ? null
      : (rawExec instanceof Date ? rawExec : new Date(rawExec as any));

    const sourceLabel = String(r.extracted?.source ?? 'unknown');

    // Source mix (whole window)
    const sm = sourceMap.get(sourceLabel) ?? { source: sourceLabel, count: 0, totalCents: 0 };
    sm.count      += 1;
    sm.totalCents += amt;
    sourceMap.set(sourceLabel, sm);

    // Trend bucket (by createdAt day, since receivedAt may straddle the boundary)
    const bucketKey = prDayKey(createAt);
    const tb = trendMap.get(bucketKey);
    if (tb) { tb.count += 1; tb.totalCents += amt; }

    // Today metrics
    if (createAt >= todayStart) {
      receivedToday.count      += 1;
      receivedToday.totalCents += amt;
    }
    if (execAt && execAt >= todayStart && r.status === 'executed') {
      postedToday.count      += 1;
      postedToday.totalCents += amt;
      // SLA: receivedAt → executedAt
      todaySlaMs.push(execAt.getTime() - recvAt.getTime());
    }
    if (r.status === 'pending' || r.status === 'approved') {
      backlog.count      += 1;
      backlog.totalCents += amt;
      if (r.status === 'pending' && queue.length < 50) {
        queue.push({
          id:           r._id,
          source:       sourceLabel,
          customer:     r.extracted?.customerName ?? '',
          phone:        r.extracted?.phone ?? '',
          amountCents:  amt,
          matchVerdict: (r.match?.overall ?? 'unverified') as string,
          receivedAt:   recvAt.toISOString(),
          status:       r.status,
        });
      }
    }
  }

  todaySlaMs.sort((a, b) => a - b);
  const sla: CfoSlaPercentiles = {
    p50Ms: percentile(todaySlaMs, 50),
    p95Ms: percentile(todaySlaMs, 95),
    maxMs: todaySlaMs.length > 0 ? todaySlaMs[todaySlaMs.length - 1] : null,
    n:     todaySlaMs.length,
  };

  const sourceMix: CfoSourceMixRow[] = [...sourceMap.values()].sort((a, b) => b.totalCents - a.totalCents);
  const trend:     CfoTrendBucket[]  = [...trendMap.values()].sort((a, b) => a.date.localeCompare(b.date));

  return {
    asOf:       now.toISOString(),
    windowDays,
    today: { received: receivedToday, posted: postedToday, backlog, sla },
    sourceMix,
    trend,
    reconciliationQueue: queue,
    // Tier 2/3 — null until Citrix worker writes these.
    iwcs: { tradingBalanceCents: null, promoBalanceCents: null, lockedFundsCents: null, openAccounts: null, suspendedAccounts: null },
    pnl:  { handleCents: null, netWinCents: null, holdPercent: null, payoutCents: null },
  };
}

// Re-export for tests / consumers that need the day-key convention.
export { todayPrKey };
