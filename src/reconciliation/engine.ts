// Reconciliation engine — matches Toast POS daily revenue against R365 net sales
// per location per day to detect discrepancies, pending records, and gaps.

import { getDailyRevenue } from '../toast/schema.js';
import { getRecentR365Rows, getR365RowsInRange } from '../r365/store.js';
import { dateToBusinessDate } from '../toast/ingest.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export type ReconStatus =
  | 'matched'        // |delta| within threshold
  | 'discrepancy'    // delta outside threshold, both sources present
  | 'r365_pending'   // R365 record exists but status = "In Progress"
  | 'missing_r365'   // Toast has revenue but no R365 record
  | 'missing_toast'; // R365 has net sales but no Toast orders

export interface ReconRecord {
  location:     string;
  date:         string;   // YYYY-MM-DD
  toastRevenue: number | null;
  r365NetSales: number | null;
  r365Status:   string;   // 'Approved' | 'In Progress' | 'missing'
  delta:        number | null; // toastRevenue - r365NetSales (null if either missing)
  deltaPct:     number | null; // |delta| / r365NetSales × 100
  status:       ReconStatus;
}

export interface ReconSummary {
  records:   ReconRecord[];
  byStatus:  Record<ReconStatus, number>;
  byLocation: Array<{
    location:       string;
    matchRate:      number; // pct of days matched
    totalDelta:     number;
    worstDate:      string | null;
    worstDelta:     number | null;
  }>;
  dateRange:  { from: string; to: string };
  fetchedAt:  string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Convert Neo4j businessDate integer 20260414 → "2026-04-14" */
function bdToIso(bd: number): string {
  const s = String(bd);
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

/**
 * "Matched" when the absolute delta is ≤ 1% of the larger figure
 * OR ≤ $10 absolute — whichever allows more tolerance.
 */
function isMatched(toast: number, r365: number): boolean {
  const diff = Math.abs(toast - r365);
  const larger = Math.max(toast, r365);
  return diff <= 10 || (larger > 0 && diff / larger <= 0.01);
}

// ─── Core reconciliation ──────────────────────────────────────────────────────

/**
 * Run Toast ↔ R365 reconciliation for the last `days` days.
 * Queries Neo4j (Toast) and MongoDB (R365) and joins on (location, date).
 */
export async function runReconciliation(days = 7): Promise<ReconSummary> {
  const now   = new Date();
  const today = dateToBusinessDate(now);
  const start = dateToBusinessDate(new Date(now.getTime() - (days - 1) * 86400000));

  const startIso = bdToIso(start);
  const endIso   = bdToIso(today);

  // Fetch both sources in parallel — R365 uses date-range query; no day cap
  const [toastRows, r365Rows] = await Promise.all([
    getDailyRevenue(start, today).catch(() => []),
    getR365RowsInRange(startIso, endIso).catch(() => []),
  ]);

  // ── Build lookup maps ────────────────────────────────────────────────────────

  // Toast: { "location|YYYY-MM-DD" → revenue }
  const toastMap = new Map<string, number>();
  for (const row of toastRows as any[]) {
    const date = bdToIso(Number(row.date));
    if (date < startIso || date > endIso) continue;
    const key = `${row.location}|${date}`;
    toastMap.set(key, (toastMap.get(key) || 0) + Number(row.revenue || 0));
  }

  // R365: { "location|YYYY-MM-DD" → { netSales, status } }
  const r365Map = new Map<string, { netSales: number; status: string }>();
  for (const row of r365Rows) {
    if (row.date < startIso || row.date > endIso) continue;
    const key = `${row.location}|${row.date}`;
    // If multiple rows per location/date (shouldn't happen), sum them
    const existing = r365Map.get(key);
    r365Map.set(key, {
      netSales: (existing?.netSales || 0) + (row.netSales || 0),
      status: row.status || 'unknown',
    });
  }

  // ── Union all keys and compute reconciliation ─────────────────────────────

  const allKeys = new Set([...toastMap.keys(), ...r365Map.keys()]);
  const records: ReconRecord[] = [];

  for (const key of allKeys) {
    const [location, date] = key.split('|');
    const toastRevenue = toastMap.has(key) ? toastMap.get(key)! : null;
    const r365Entry    = r365Map.get(key);
    const r365NetSales = r365Entry ? r365Entry.netSales : null;
    const r365Status   = r365Entry ? r365Entry.status : 'missing';

    let delta: number | null = null;
    let deltaPct: number | null = null;
    let status: ReconStatus;

    if (toastRevenue !== null && r365NetSales !== null) {
      delta    = Math.round((toastRevenue - r365NetSales) * 100) / 100;
      deltaPct = r365NetSales > 0
        ? Math.round((Math.abs(delta) / r365NetSales) * 10000) / 100
        : null;

      if (r365Status === 'In Progress') {
        status = 'r365_pending';
      } else if (isMatched(toastRevenue, r365NetSales)) {
        status = 'matched';
      } else {
        status = 'discrepancy';
      }
    } else if (toastRevenue !== null) {
      status = 'missing_r365';
    } else {
      status = 'missing_toast';
    }

    records.push({
      location,
      date,
      toastRevenue:  toastRevenue !== null ? Math.round(toastRevenue * 100) / 100 : null,
      r365NetSales:  r365NetSales !== null ? Math.round(r365NetSales * 100) / 100 : null,
      r365Status,
      delta,
      deltaPct,
      status,
    });
  }

  // Sort by date desc, then location
  records.sort((a, b) => {
    if (b.date !== a.date) return b.date.localeCompare(a.date);
    return a.location.localeCompare(b.location);
  });

  // ── Aggregate by status ──────────────────────────────────────────────────────

  const byStatus: Record<ReconStatus, number> = {
    matched: 0,
    discrepancy: 0,
    r365_pending: 0,
    missing_r365: 0,
    missing_toast: 0,
  };
  for (const r of records) byStatus[r.status]++;

  // ── Aggregate by location ────────────────────────────────────────────────────

  const locMap = new Map<string, { total: number; matched: number; totalDelta: number; worst: { date: string; delta: number } | null }>();
  for (const r of records) {
    if (!locMap.has(r.location)) locMap.set(r.location, { total: 0, matched: 0, totalDelta: 0, worst: null });
    const agg = locMap.get(r.location)!;
    agg.total++;
    if (r.status === 'matched') agg.matched++;
    if (r.delta !== null) {
      agg.totalDelta += r.delta;
      if (!agg.worst || Math.abs(r.delta) > Math.abs(agg.worst.delta)) {
        agg.worst = { date: r.date, delta: r.delta };
      }
    }
  }

  const byLocation = [...locMap.entries()]
    .map(([location, agg]) => ({
      location,
      matchRate:   agg.total > 0 ? Math.round((agg.matched / agg.total) * 1000) / 10 : 0,
      totalDelta:  Math.round(agg.totalDelta * 100) / 100,
      worstDate:   agg.worst?.date ?? null,
      worstDelta:  agg.worst?.delta ?? null,
    }))
    .sort((a, b) => a.matchRate - b.matchRate); // worst match rate first

  return {
    records,
    byStatus,
    byLocation,
    dateRange: { from: startIso, to: endIso },
    fetchedAt: new Date().toISOString(),
  };
}
