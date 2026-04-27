// Live data-freshness probe for every agent.
//
// Every numeric question an agent answers is conditional on the freshness of
// the underlying source. This tool exposes that condition as a single
// structured payload so the agent can:
//   - disclose data age in its answer ("R365 last imported yesterday at 11pm")
//   - skip stale paths ("reconciliation hasn't run in 6 days, the over/short
//     numbers are unposted")
//   - surface broken pipes ("two email accounts need reconnect")
//
// Hard contract: this tool MUST NOT throw. Each subsystem query is wrapped so
// a single backend hiccup never collapses the whole probe — instead the
// affected section returns { error: '...' } and the agent knows that signal
// is unavailable. If freshness is itself unreliable, the agent must say so;
// silent partial results are the failure mode we're avoiding.

import { getDb } from '../db/mongo.js';
import { query as cypherRead } from '../graph/driver.js';
import { dssApprovalsCol } from '../reconciliation/audit_store.js';
import { accountsCol } from '../db/mongo.js';
import { todayBusinessDate } from '../toast/ingest.js';

/** YYYYMMDD int (e.g. 20260427) → ISO date string (2026-04-27). */
function ymdIntToIso(n: number | null | undefined): string | null {
  if (n == null) return null;
  const s = String(n).padStart(8, '0');
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

export interface DataFreshness {
  fetched_at: string;
  now_iso: string;
  toast_pos:      ToastFreshness | { error: string };
  r365:           R365Freshness | { error: string };
  reconciliation: ReconciliationFreshness | { error: string };
  email:          EmailFreshness | { error: string };
}

interface ToastFreshness {
  /** Most recent businessDate seen in Neo4j across all locations (YYYY-MM-DD). */
  latest_business_date: string | null;
  /** Total ToastOrder rows for that latest businessDate. 0 = today's data hasn't started landing. */
  n_orders_latest_date: number;
  /** Today's businessDate per America/New_York. Compare to latest_business_date for staleness. */
  today_business_date: string;
  /** True when latest_business_date < today — Toast is behind. */
  behind_today: boolean;
}

interface R365Freshness {
  /** Most recent reportDate persisted (YYYY-MM-DD). */
  latest_business_date: string | null;
  /** When that latest report was written into Mongo (ISO). */
  latest_saved_at: string | null;
  /** R365 day-rows in last 7 days where status != 'Approved' — books unposted. */
  days_pending_review: number;
  /** Up to 10 location/date pairs that are still pending — what to flag. */
  pending_sample: Array<{ location: string; date: string; status: string }>;
}

interface ReconciliationFreshness {
  /** When the last DSS approval attempt was started (ISO). */
  last_run_at: string | null;
  /** Status of that last attempt — 'pending' means still in flight. */
  last_run_status: string | null;
  /** Currently in-flight attempts. > 0 means a Playwright job hasn't completed. */
  pending_count: number;
  /** Failed attempts in the last 24h. > 0 means manual review is needed. */
  failed_24h: number;
}

interface EmailFreshness {
  accounts_total: number;
  accounts_needing_reauth: number;
  /** Email addresses currently broken — the user can scan this list directly. */
  accounts_needing_reauth_addresses: string[];
  /** Most recent successful refresh across any account (ISO). null = nothing has refreshed since deploy. */
  last_successful_refresh_at: string | null;
}

// ─── Per-source probes ────────────────────────────────────────────────────────

async function probeToast(): Promise<ToastFreshness> {
  // Single Cypher round-trip: latest businessDate (stored as YYYYMMDD int)
  // + count of orders for that date.
  const rows = await cypherRead<{ d: number | null; n: number }>(
    `MATCH (o:ToastOrder)
     WITH max(o.businessDate) AS d
     OPTIONAL MATCH (o2:ToastOrder { businessDate: d })
     RETURN d AS d, count(o2) AS n`,
  );
  const latestInt = rows[0]?.d ?? null;
  const n         = Number(rows[0]?.n ?? 0);
  const todayInt  = todayBusinessDate();
  return {
    latest_business_date: ymdIntToIso(latestInt),
    n_orders_latest_date: n,
    today_business_date:  ymdIntToIso(todayInt) || '',
    behind_today: latestInt != null && latestInt < todayInt,
  };
}

async function probeR365(): Promise<R365Freshness> {
  const db = await getDb();
  const col = db.collection('r365_daily_sales');
  // Most recent reportDate + when it was saved.
  const latestDoc = await col.findOne<any>({}, { sort: { savedAt: -1 } });
  const latestDate    = latestDoc?.reportDate ?? null;
  const latestSavedAt = latestDoc?.savedAt ? new Date(latestDoc.savedAt).toISOString() : null;

  // Pending rows in last 7 days — fan in across per-bakery collections.
  const cutoff = new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10);
  const perBakery = await db.listCollections({ name: { $regex: /^bakery_.*_r365$/ } as any }).toArray();
  let pendingCount = 0;
  const sample: Array<{ location: string; date: string; status: string }> = [];
  await Promise.all(perBakery.map(async ci => {
    const c = db.collection(ci.name);
    const rows = await c.find<any>(
      { date: { $gte: cutoff }, status: { $ne: 'Approved' } },
      { projection: { location: 1, date: 1, status: 1 }, limit: 50 },
    ).toArray();
    pendingCount += rows.length;
    for (const r of rows) {
      if (sample.length < 10) sample.push({ location: r.location, date: r.date, status: r.status });
    }
  }));

  return {
    latest_business_date: latestDate,
    latest_saved_at: latestSavedAt,
    days_pending_review: pendingCount,
    pending_sample: sample,
  };
}

async function probeReconciliation(): Promise<ReconciliationFreshness> {
  const col = await dssApprovalsCol();
  const last = await col.findOne<any>({}, { sort: { startedAt: -1 } });
  const pendingCount = await col.countDocuments({ status: 'pending' });
  const since24h = new Date(Date.now() - 24 * 3600_000);
  const failed24h = await col.countDocuments({ status: 'failed', startedAt: { $gte: since24h } });
  return {
    last_run_at: last?.startedAt ? new Date(last.startedAt).toISOString() : null,
    last_run_status: last?.status ?? null,
    pending_count: pendingCount,
    failed_24h: failed24h,
  };
}

async function probeEmail(): Promise<EmailFreshness> {
  const col = await accountsCol();
  const all = await col.find<any>({}).toArray();
  const broken = all.filter(a => a.needsReauth === true);
  const lastRefresh = all
    .map(a => (a.lastRefreshAt ? new Date(a.lastRefreshAt).getTime() : 0))
    .reduce((a, b) => Math.max(a, b), 0);
  return {
    accounts_total: all.length,
    accounts_needing_reauth: broken.length,
    accounts_needing_reauth_addresses: broken.map(a => a.address),
    last_successful_refresh_at: lastRefresh ? new Date(lastRefresh).toISOString() : null,
  };
}

// ─── Public entrypoint ────────────────────────────────────────────────────────

export async function getDataFreshness(): Promise<DataFreshness> {
  const startedAt = Date.now();
  const [toast, r365, recon, email] = await Promise.allSettled([
    probeToast(),
    probeR365(),
    probeReconciliation(),
    probeEmail(),
  ]);
  const settle = <T>(r: PromiseSettledResult<T>): T | { error: string } =>
    r.status === 'fulfilled' ? r.value : { error: (r.reason?.message || String(r.reason)).slice(0, 240) };

  return {
    fetched_at: new Date(startedAt).toISOString(),
    now_iso:    new Date().toISOString(),
    toast_pos:      settle(toast),
    r365:           settle(r365),
    reconciliation: settle(recon),
    email:          settle(email),
  };
}
