// Auto-populate uber_reconciliation_ledger from cao_store_mapping.
//
// Idempotent. For each configured location × each of the last N completed
// Mon→Sun pay periods, ensure a ledger row exists. After ensuring rows,
// run the settlement-date promotion sweep (expected → ready). Designed
// to be called from a daily cron OR an admin route OR the smoke test.
//
// The N-period lookback is configurable (default 4 weeks). Older rows
// don't get auto-created — if an operator needs to reconcile a pay
// period beyond the lookback window, they create the row directly.

import { storeMappingCol } from './uber-store-mapping.js';
import {
  ensureLedgerRow,
  promoteExpiredToReady,
  listLedger,
  type UberLedgerRow,
} from './uber-ledger.js';

export interface PopulateLedgerOptions {
  /** How many completed Mon→Sun pay periods back to seed. Default 4. */
  lookbackWeeks?:    number;
  /** Override "now" — used by tests. */
  asOf?:             Date;
  /** Restrict to one locationCode (optional). */
  onlyLocation?:     string;
}

export interface PopulateLedgerResult {
  asOf:           string;
  periodsCovered: { start: string; end: string; settlement: string }[];
  locations:      string[];
  rowsEnsured:    number;
  rowsPromoted:   number;
}

export async function populateUberLedger(opts: PopulateLedgerOptions = {}): Promise<PopulateLedgerResult> {
  const asOf = opts.asOf ?? new Date();
  const lookback = Math.max(1, Math.min(opts.lookbackWeeks ?? 4, 26));

  // 1. Discover configured locations from cao_store_mapping.
  const mapCol = await storeMappingCol();
  const filter: Record<string, unknown> = {};
  if (opts.onlyLocation) filter.locationCode = opts.onlyLocation;
  const mappings = await mapCol.find(filter, { projection: { locationCode: 1 } }).toArray();
  const locations = mappings.map(m => m.locationCode);

  // 2. Compute the last `lookback` completed Mon→Sun periods (including
  //    the just-closed one). The seeder includes the JUST-COMPLETED week
  //    so the row exists by the time settlement passes.
  const periods: { start: string; end: string; settlement: string }[] = [];
  // Most-recent completed Sunday.
  const today = atMidnightUtc(asOf);
  const dow   = today.getUTCDay();                          // 0=Sun, 1=Mon, ...
  const daysBackToLastSunday = dow === 0 ? 7 : dow;         // step into the past
  let cursor = addDays(today, -daysBackToLastSunday);       // a Sunday
  for (let i = 0; i < lookback; i++) {
    const end       = new Date(cursor);
    const start     = addDays(end, -6);
    const settlement = addDays(end, 2);                     // typically Tue after period close
    periods.push({
      start:      toISO(start),
      end:        toISO(end),
      settlement: toISO(settlement),
    });
    cursor = addDays(cursor, -7);
  }

  // 3. Ensure ledger rows exist for each (location, period) cross.
  let rowsEnsured = 0;
  for (const loc of locations) {
    for (const p of periods) {
      const before = await listLedger({ locationCode: loc, payPeriodStart: p.start, limit: 1 });
      await ensureLedgerRow({
        locationCode:           loc,
        payPeriodStart:         p.start,
        payPeriodEnd:           p.end,
        expectedSettlementDate: p.settlement,
      });
      if (before.length === 0) rowsEnsured += 1;
    }
  }

  // 4. Promotion sweep — any `expected` row whose settlement date is now
  //    in the past becomes `ready`.
  const rowsPromoted = await promoteExpiredToReady(asOf);

  return {
    asOf:           toISO(today),
    periodsCovered: periods,
    locations,
    rowsEnsured,
    rowsPromoted,
  };
}

// ─── Date utilities (UTC throughout for determinism) ───────────────────────

function atMidnightUtc(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}
function addDays(d: Date, n: number): Date {
  const out = new Date(d);
  out.setUTCDate(out.getUTCDate() + n);
  return out;
}
function toISO(d: Date): string {
  return d.toISOString().slice(0, 10);
}

// Re-export for the route handlers.
export type { UberLedgerRow };
