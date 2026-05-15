// Parser for the UEM "order-detail" CSV export (the file the operator
// downloads from Payments → Payouts → Statements → Download in their
// browser). The export is per-order, per-item rows, with the
// order-summary row carrying all financial fields and item rows below
// it carrying per-item detail. We only need the order-summary rows.
//
// Filename pattern observed:
//   <export-uuid>-united_states.csv
//
// Schema (61 columns; the ones we use):
//   Shop name                         — populated on summary rows, empty on item rows
//   Order ID                          — short hash like "#84BC7"
//   Workflow ID                       — full UUID, groups summary+items
//   Order date                        — DD/MM/YYYY (UEM ships intl format)
//   Sales (incl. tax)                 — gross customer revenue
//   Order error adjustments (incl. tax) — Carlos's NOE Adj (negative)
//   Marketplace Fee                   — Uber commission (negative)
//   Tax on Marketplace Fee            — usually $0
//   Delivery network fee              — additional commission piece
//   Tax on delivery network fee
//   Order processing fee
//   Delivery Fee                      — when Uber doesn't fulfil delivery
//   Tax on delivery fee
//   Marketing adjustment              — Uber-funded promo adjustment
//   Offers on items (incl. tax)       — Uber-funded item discounts
//   Delivery offer redemptions (incl. tax)
//   Offer Redemption Fee
//   Other payments                    — catch-all that maps to Carlos's "Marketing" line
//   Marketplace facilitator tax       — MFT (negative)
//   Marketplace facilitator tax adjustment
//   Total payout                      — bottom-line; settles to merchant bank
//   Payout date                       — DD/MM/YYYY when payout settled (blank if not yet settled)
//
// Algebra (verified against Quail Roost 5/11-5/15, ties to the cent):
//   Total Payout =
//       Sales (incl. tax)
//     + Order error adjustments (incl. tax)
//     + Offers on items (incl. tax) + Delivery offer redemptions (incl. tax)
//     + Offer Redemption Fee + Bag fee + Marketing adjustment
//     + Marketplace Fee + Tax on Marketplace Fee
//     + Delivery network fee + Tax on delivery network fee + Order processing fee
//     + Delivery Fee + Tax on delivery fee + Tips + Capital payments
//     + Container Deposit Fee + Other payments
//     + Marketplace facilitator tax adjustment + Marketplace facilitator tax
//     + Backup withholding tax

import { parse as csvParse } from 'csv-parse/sync';

import type { UberPayout, UberDailyPayoutDay } from './uber-commit-types.js';

export interface ParsedUemPayoutCsv {
  /** UEM "Shop name" verbatim (e.g. "CAO Bakery & Cafe (Quail Roost)"). The
   *  ingest route maps these to R365 location codes via cao_store_mapping. */
  shopName:        string;
  /** Mon→Sun pay period (Carlos's R-UBER-2). Inferred from the spread of
   *  order dates (we bucket each order into the Mon→Sun window it falls in). */
  payPeriodStart:  string;        // ISO YYYY-MM-DD (Monday)
  payPeriodEnd:    string;        // ISO YYYY-MM-DD (Sunday)
  /** Number of order-summary rows aggregated. */
  orderCount:      number;
  /** The UberPayout shape the LangGraph already consumes. */
  payout:          UberPayout;
}

export interface ParseUemPayoutCsvResult {
  groups:          ParsedUemPayoutCsv[];
  /** Distinct shop names seen — used for the "auto-discover unmapped
   *  locations" step in the ingest route. */
  shopNames:       string[];
  /** Date range covered by the file (informational). */
  dateRange:       { earliestISO: string | null; latestISO: string | null };
  /** Whether the file appears to be a wide multi-period export. */
  spannedWeeks:    number;
}

// CSV column names — exact strings as emitted by UEM. Don't rename even
// when the trailing space looks like a typo (UEM ships it that way).
const COL = {
  shop:          'Shop name',
  orderId:       'Order ID',
  workflowId:    'Workflow ID',
  orderDate:     'Order date',
  payoutDate:    'Payout date',

  salesExcl:     'Sales (excl. tax)',
  taxSales:      'Tax on sales',
  salesIncl:     'Sales (incl. tax)',

  noeExcl:       'Order error adjustments',
  taxNoe:        'Tax on order error adjustments',
  noeIncl:       'Order error adjustments (incl. tax)',

  offersIncl:    'Offers on items (incl. tax)',
  deliveryOffer: 'Delivery offer redemptions (incl. tax)',
  offerRedemp:   'Offer Redemption Fee',
  bagFee:        'Bag fee',
  marketingAdj:  'Marketing adjustment',
  otherPay:      'Other payments',

  mktFee:        'Marketplace Fee',
  taxMktFee:     'Tax on Marketplace Fee',
  deliveryNet:   'Delivery network fee',
  taxDelNet:     'Tax on delivery network fee',
  procFee:       'Order processing fee',
  deliveryFee:   'Delivery Fee',
  taxDelFee:     'Tax on delivery fee',
  tips:          'Tips',
  capital:       'Capital payments',
  container:     'Container Deposit Fee',

  mftAdj:        'Marketplace facilitator tax adjustment',
  mft:           'Marketplace facilitator tax',
  backupTax:     'Backup withholding tax',

  // UEM ships the header as "Total payout " (trailing space). csv-parse
  // strips that when `trim: true`, so the actual key we look up is
  // "Total payout" without it.
  totalPayout:   'Total payout',
} as const;

// ─── Schema validation ────────────────────────────────────────────────────
//
// Before ANY parse / DB write, verify the file's header row matches the
// UEM payout export shape. Catches the common mistake of dropping the
// "inaccurate orders" report or a non-Uber CSV — both of which would
// otherwise parse to zero groups (silent) or produce nonsense ledger
// rows (catastrophic). All fields below appear in every UEM payout
// export observed in production; missing any of them = not the right
// file.

const REQUIRED_COLUMNS: string[] = [
  // Identity
  COL.shop, COL.orderId, COL.workflowId, COL.orderDate, COL.payoutDate,
  // Sales
  COL.salesExcl, COL.taxSales, COL.salesIncl,
  // NOE (order error adjustments)
  COL.noeExcl, COL.taxNoe, COL.noeIncl,
  // Promo / marketing
  COL.offersIncl, COL.deliveryOffer, COL.offerRedemp, COL.bagFee,
  COL.marketingAdj, COL.otherPay,
  // Uber fees
  COL.mktFee, COL.taxMktFee, COL.deliveryNet, COL.taxDelNet, COL.procFee,
  COL.deliveryFee, COL.taxDelFee, COL.tips, COL.capital, COL.container,
  // MFT (marketplace facilitator tax)
  COL.mftAdj, COL.mft, COL.backupTax,
  // Bottom line
  COL.totalPayout,
];

export interface UemHeaderValidation {
  ok:               boolean;
  /** Columns from REQUIRED_COLUMNS that were NOT present in the header. */
  missingColumns:   string[];
  /** Headers actually observed in the file (after trim + BOM strip). */
  observedColumns:  string[];
  /** Cheap heuristic — file appears to be UEM-shaped (>50% of required
   *  columns present). Used to distinguish "wrong UEM report" from
   *  "totally unrelated CSV". */
  appearsToBeUem:   boolean;
}

/**
 * Validate that the supplied CSV body has a UEM payout export header row.
 * Does NOT parse beyond the header line — fast, cheap, side-effect free.
 *
 * Returns ok=true only when every REQUIRED_COLUMNS entry is present. The
 * graph refuses with `csv_wrong_columns` otherwise; the operator gets a
 * list of missing columns so they know what report they actually dropped.
 */
export function validateUemPayoutCsvHeader(input: string): UemHeaderValidation {
  // Strip BOM + take just the first non-empty line.
  const stripped   = input.replace(/^﻿/, '');
  const firstLine  = (stripped.split(/\r?\n/).find(line => line.trim() !== '') ?? '');
  if (!firstLine) {
    return { ok: false, missingColumns: REQUIRED_COLUMNS, observedColumns: [], appearsToBeUem: false };
  }
  // Parse only the header row through csv-parse so quoted commas + the
  // trailing-space-in-"Total payout " quirk are handled the same way the
  // real parser will handle them.
  let observedColumns: string[];
  try {
    const headerRecords = csvParse(firstLine, {
      columns:           false,
      bom:               true,
      skip_empty_lines:  true,
      relax_column_count:true,
      trim:              true,
      to_line:           1,
    }) as string[][];
    observedColumns = headerRecords[0] ?? [];
  } catch {
    return { ok: false, missingColumns: REQUIRED_COLUMNS, observedColumns: [], appearsToBeUem: false };
  }
  const present       = new Set(observedColumns.map(c => c.trim()));
  const missing       = REQUIRED_COLUMNS.filter(c => !present.has(c));
  const matchedCount  = REQUIRED_COLUMNS.length - missing.length;
  const appearsToBeUem = matchedCount >= Math.ceil(REQUIRED_COLUMNS.length / 2);
  return { ok: missing.length === 0, missingColumns: missing, observedColumns, appearsToBeUem };
}

// ─── Public API ──────────────────────────────────────────────────────────

export function parseUemPayoutCsv(input: string | Buffer): ParseUemPayoutCsvResult {
  const records = csvParse(input, {
    columns:           true,
    bom:               true,
    skip_empty_lines:  true,
    relax_column_count:true,
    trim:              true,
  }) as Array<Record<string, string>>;

  // Order-summary rows: Shop name populated. Item-detail rows have it blank.
  const summaries = records.filter(r => (r[COL.shop] || '').trim() !== '');

  // Aggregate per (shop, payPeriodStart). We bucket each order into the
  // Mon→Sun window its Order date falls in.
  const groups = new Map<string, ParsedUemPayoutCsv>();

  let earliestISO: string | null = null;
  let latestISO:   string | null = null;
  const shopNamesSeen = new Set<string>();

  for (const r of summaries) {
    const shop = (r[COL.shop] || '').trim();
    shopNamesSeen.add(shop);

    const orderDateISO = parseUemDate(r[COL.orderDate]);
    if (!orderDateISO) continue;     // skip rows we can't date

    if (!earliestISO || orderDateISO < earliestISO) earliestISO = orderDateISO;
    if (!latestISO   || orderDateISO > latestISO)   latestISO   = orderDateISO;

    const { startISO: payPeriodStart, endISO: payPeriodEnd } = monThruSunFor(orderDateISO);
    const key = `${shop}|${payPeriodStart}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        shopName:       shop,
        payPeriodStart,
        payPeriodEnd,
        orderCount:     0,
        payout: {
          totalPayout:                   0,
          earnings:                      0,
          marketing:                     0,
          uberFees:                      0,
          netOrderErrorAdjustments:      0,
          netTaxes:                      0,
          taxOnEarnings:                 0,
          taxOnNetOrderErrorAdjustments: 0,
          marketplaceFacilitatorTax:     0,
          settlementDate:                '',          // filled below
          transactionId:                 '',          // filled below
          readAt:                        new Date().toISOString(),
          dailyBreakdown:                [],
        },
      };
      groups.set(key, g);
    }

    g.orderCount += 1;

    // ─── Earnings (Carlos's gross-of-everything pre-fee line) ──────
    // Carlos's "Earnings" maps to Uber's "Sales (excl. tax)" — net-of-tax
    // gross-revenue figure. The customer-collected tax goes through
    // taxOnEarnings separately.
    g.payout.earnings      += num(r[COL.salesExcl]);
    g.payout.taxOnEarnings += num(r[COL.taxSales]);

    // ─── 70500 Marketing & Advertising ─────────────────────────────
    // Uber-funded marketing components — Marketing adjustment +
    // promotional offers + delivery offer redemptions + offer redemption
    // fee + the catch-all "Other payments" (which empirically absorbs
    // the BD's marketing line for CAO).
    g.payout.marketing +=
      num(r[COL.marketingAdj])
      + num(r[COL.offersIncl])
      + num(r[COL.deliveryOffer])
      + num(r[COL.offerRedemp])
      + num(r[COL.bagFee])
      + num(r[COL.otherPay]);

    // ─── 50603 Delivery /Commission - Third party (Uber Fees) ──────
    // Marketplace Fee + tax + delivery network fee + tax + processing
    // fee + delivery fee + tax. (Tips + Capital + Container are passthroughs
    // that net to zero on the payout side; not Uber's fee for our books.)
    g.payout.uberFees +=
      num(r[COL.mktFee])
      + num(r[COL.taxMktFee])
      + num(r[COL.deliveryNet])
      + num(r[COL.taxDelNet])
      + num(r[COL.procFee])
      + num(r[COL.deliveryFee])
      + num(r[COL.taxDelFee]);

    // ─── 45000 Refunds (NOE Adj) ─────────────────────────────────
    // The (incl. tax) variant is what hits the payout — the tax piece is
    // the taxOnNetOrderErrorAdjustments memo line.
    g.payout.netOrderErrorAdjustments += num(r[COL.noeIncl]);
    g.payout.taxOnNetOrderErrorAdjustments += num(r[COL.taxNoe]);

    // ─── 23002 Marketplace Facilitator Tax ───────────────────────
    g.payout.marketplaceFacilitatorTax +=
      num(r[COL.mft])
      + num(r[COL.mftAdj]);

    // ─── Bottom line ─────────────────────────────────────────────
    g.payout.totalPayout += num(r[COL.totalPayout]);

    // ─── Daily breakdown — accumulate by Order date ──────────────
    const day = (g.payout.dailyBreakdown ??= []).find(d => d.date === orderDateISO);
    if (day) {
      day.sales       += num(r[COL.salesExcl]);
      day.totalPayout += num(r[COL.totalPayout]);
    } else {
      g.payout.dailyBreakdown!.push({
        date:        orderDateISO,
        sales:       num(r[COL.salesExcl]),
        totalPayout: num(r[COL.totalPayout]),
      });
    }

    // ─── Settlement date — first non-blank Payout date wins ──────
    if (!g.payout.settlementDate) {
      const pd = parseUemDate(r[COL.payoutDate]);
      if (pd) g.payout.settlementDate = pd;
    }

    // ─── Transaction id — first Workflow ID makes a stable handle ──
    if (!g.payout.transactionId) {
      g.payout.transactionId = (r[COL.workflowId] || '').trim();
    }
  }

  // netTaxes: Carlos's identity. Per the walkthrough:
  //    netTaxes = taxOnEarnings + taxOnNoeAdj + marketplaceFacilitatorTax
  // Should sum to ≈$0 by design (the customer-collected tax is remitted
  // via MFT). We keep it as a memo line for the LangGraph's UEM
  // self-check (gate fetch_uber_payout).
  for (const g of groups.values()) {
    g.payout.netTaxes = round2(
      g.payout.taxOnEarnings
      + g.payout.taxOnNetOrderErrorAdjustments
      + g.payout.marketplaceFacilitatorTax,
    );
    // Round everything to 2dp now that aggregation is done.
    g.payout.totalPayout               = round2(g.payout.totalPayout);
    g.payout.earnings                  = round2(g.payout.earnings);
    g.payout.marketing                 = round2(g.payout.marketing);
    g.payout.uberFees                  = round2(g.payout.uberFees);
    g.payout.netOrderErrorAdjustments  = round2(g.payout.netOrderErrorAdjustments);
    g.payout.taxOnEarnings             = round2(g.payout.taxOnEarnings);
    g.payout.taxOnNetOrderErrorAdjustments = round2(g.payout.taxOnNetOrderErrorAdjustments);
    g.payout.marketplaceFacilitatorTax = round2(g.payout.marketplaceFacilitatorTax);
    // Sort daily breakdown chronologically.
    g.payout.dailyBreakdown!.sort((a, b) => a.date.localeCompare(b.date));
    // Round daily breakdown too.
    for (const d of g.payout.dailyBreakdown!) {
      d.sales       = round2(d.sales);
      d.totalPayout = round2(d.totalPayout);
    }
    // If we never found a Payout date in the rows, fall back to "Tuesday
    // after the pay-period end" — Carlos's R-UBER-6.
    if (!g.payout.settlementDate) {
      g.payout.settlementDate = tuesdayAfter(g.payPeriodEnd);
    }
  }

  const result: ParseUemPayoutCsvResult = {
    groups:    [...groups.values()].sort((a, b) =>
      a.shopName.localeCompare(b.shopName) || a.payPeriodStart.localeCompare(b.payPeriodStart),
    ),
    shopNames: [...shopNamesSeen].sort(),
    dateRange: { earliestISO, latestISO },
    spannedWeeks: spannedWeeksOf(earliestISO, latestISO),
  };

  return result;
}

// ─── Helpers ─────────────────────────────────────────────────────────────

function num(s: string | undefined | null): number {
  if (s === undefined || s === null || s === '') return 0;
  const v = Number(String(s).replace(/[$,]/g, '').trim());
  return Number.isFinite(v) ? v : 0;
}

function round2(n: number): number { return Math.round(n * 100) / 100; }

/** UEM ships dates as DD/MM/YYYY in this export (verified empirically:
 *  the file we received showed "11/05/2026" for orders in May, and the
 *  file's titled date range was 2026-05-01..2026-05-11). Parse defensively
 *  — also accept YYYY-MM-DD in case UEM changes format. */
function parseUemDate(raw: string | undefined): string | null {
  if (!raw) return null;
  const s = raw.trim();
  if (!s) return null;
  // ISO format passthrough.
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  // DD/MM/YYYY.
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s);
  if (m) {
    const dd = m[1].padStart(2, '0');
    const mm = m[2].padStart(2, '0');
    return `${m[3]}-${mm}-${dd}`;
  }
  return null;
}

/** Carlos's R-UBER-2: Uber pay periods are Mon 00:00 through Sun 23:59.
 *  Given any ISO date, return the (Mon, Sun) ISO pair of the week it falls
 *  in. (Uses UTC arithmetic — the values are date-only so DST doesn't
 *  affect us.) */
function monThruSunFor(iso: string): { startISO: string; endISO: string } {
  const d = new Date(`${iso}T00:00:00Z`);
  const dow = d.getUTCDay();           // 0 = Sun, 1 = Mon, ...
  const daysSinceMon = (dow + 6) % 7;  // 0 when Mon, 6 when Sun
  const mon = new Date(d);
  mon.setUTCDate(d.getUTCDate() - daysSinceMon);
  const sun = new Date(mon);
  sun.setUTCDate(mon.getUTCDate() + 6);
  return {
    startISO: mon.toISOString().slice(0, 10),
    endISO:   sun.toISOString().slice(0, 10),
  };
}

/** Uber payouts settle 2 business days after period close (Tue after Sun). */
function tuesdayAfter(sunIso: string): string {
  const d = new Date(`${sunIso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 2);
  return d.toISOString().slice(0, 10);
}

function spannedWeeksOf(earliestISO: string | null, latestISO: string | null): number {
  if (!earliestISO || !latestISO) return 0;
  const e = new Date(`${earliestISO}T00:00:00Z`).getTime();
  const l = new Date(`${latestISO}T00:00:00Z`).getTime();
  return Math.max(1, Math.ceil((l - e) / (7 * 86_400_000)));
}
