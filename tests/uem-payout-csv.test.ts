// Parser tests against synthetic + real UEM payout CSV.
//
// The synthetic fixtures pin the column→BD-line mapping; the real-file
// test (skipped if the local download isn't present) verifies the parser
// runs cleanly on a 5,800-row export and the per-location totals match
// what we computed by hand in the conversation that produced this file.

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import {
  parseUemPayoutCsv,
  validateUemPayoutCsvHeader,
} from '../src/reconciliation/uem-payout-csv.js';

// ─── Synthetic fixtures ─────────────────────────────────────────────────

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
    'Order date':                             '11/05/2026',     // DD/MM/YYYY → 2026-05-11
    'Sales (excl. tax)':                      18.69,
    'Tax on sales':                           1.31,
    'Sales (incl. tax)':                      20.00,
    'Order error adjustments':                0,
    'Tax on order error adjustments':         0,
    'Order error adjustments (incl. tax)':    0,
    'Offers on items (incl. tax)':            0,
    'Delivery offer redemptions (incl. tax)': 0,
    'Offer Redemption Fee':                   0,
    'Bag fee':                                0,
    'Marketing adjustment':                   0,
    'Marketplace Fee':                        -5.23,
    'Tax on Marketplace Fee':                 0,
    'Delivery network fee':                   0,
    'Tax on delivery network fee':            0,
    'Order processing fee':                   0,
    'Delivery Fee':                           0,
    'Tax on delivery fee':                    0,
    'Tips':                                   0,
    'Capital payments':                       0,
    'Container Deposit Fee':                  0,
    'Other payments':                         0,
    'Marketplace facilitator tax adjustment': 0,
    'Marketplace facilitator tax':            -1.31,
    'Backup withholding tax':                 0,
    'Total payout ':                          13.46,
    'Payout date':                            '14/05/2026',     // DD/MM/YYYY → 2026-05-14
    ...overrides,
  };
  // Build the row in the exact column order of HEADER.
  return HEADER.split(',').map(col => {
    const v = defaults[col];
    return v === undefined ? '' : String(v);
  }).join(',');
}

function csvFile(rows: string[]): string {
  return `﻿${HEADER}\n${rows.join('\n')}\n`;
}

// ─── Tests ──────────────────────────────────────────────────────────────

describe('parseUemPayoutCsv — synthetic', () => {
  it('parses one order, one location, one pay period', () => {
    const csv = csvFile([row()]);
    const r = parseUemPayoutCsv(csv);
    expect(r.groups).toHaveLength(1);
    const g = r.groups[0];
    expect(g.shopName).toBe('CAO Bakery & Cafe (Quail Roost)');
    expect(g.payPeriodStart).toBe('2026-05-11');     // Mon
    expect(g.payPeriodEnd).toBe('2026-05-17');       // Sun
    expect(g.orderCount).toBe(1);
    expect(g.payout.totalPayout).toBe(13.46);
    expect(g.payout.earnings).toBe(18.69);
    expect(g.payout.marketplaceFacilitatorTax).toBe(-1.31);
    expect(g.payout.uberFees).toBe(-5.23);
    expect(g.payout.settlementDate).toBe('2026-05-14');
  });

  it('skips item-detail rows (Shop name blank)', () => {
    // Add an item-detail row after the summary — Shop name empty.
    const itemRow = HEADER.split(',').map(c => c === 'Item name' ? 'Empanada' : c === 'Workflow ID' ? 'workflow-test-uuid' : '').join(',');
    const csv = csvFile([row(), itemRow]);
    const r = parseUemPayoutCsv(csv);
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0].orderCount).toBe(1);          // ← item row didn't double-count
  });

  it('groups by (shop, Mon-Sun pay period)', () => {
    const csv = csvFile([
      row({ 'Order date': '11/05/2026' }),                                 // 2026-05-11 → period starts 5/11
      row({ 'Order date': '14/05/2026' }),                                 // same period 5/11..5/17
      row({ 'Order date': '18/05/2026' }),                                 // 2026-05-18 → next period 5/18..5/24
      row({ 'Shop name': 'CAO Bakery & Cafe (Hollywood)', 'Order date': '11/05/2026' }),
    ]);
    const r = parseUemPayoutCsv(csv);
    expect(r.groups).toHaveLength(3);                // 2 weeks × 1 store + 1 week × 2nd store
    const periods = new Set(r.groups.map(g => `${g.shopName}|${g.payPeriodStart}`));
    expect(periods.has('CAO Bakery & Cafe (Quail Roost)|2026-05-11')).toBe(true);
    expect(periods.has('CAO Bakery & Cafe (Quail Roost)|2026-05-18')).toBe(true);
    expect(periods.has('CAO Bakery & Cafe (Hollywood)|2026-05-11')).toBe(true);
  });

  it('aggregates Total payout — algebra ties to the cent', () => {
    // Three orders with non-trivial amounts; check Total payout sum.
    const csv = csvFile([
      row({ 'Sales (incl. tax)': 100.00, 'Marketplace Fee': -25.00, 'Marketplace facilitator tax': -6.00, 'Total payout ': 69.00 }),
      row({ 'Sales (incl. tax)':  50.00, 'Marketplace Fee': -12.50, 'Marketplace facilitator tax': -3.00, 'Total payout ': 34.50 }),
      row({ 'Sales (incl. tax)':  20.00, 'Marketplace Fee':  -5.23, 'Marketplace facilitator tax': -1.31, 'Total payout ': 13.46 }),
    ]);
    const r = parseUemPayoutCsv(csv);
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0].payout.totalPayout).toBe(116.96);
    expect(r.groups[0].payout.uberFees).toBe(-42.73);
    expect(r.groups[0].payout.marketplaceFacilitatorTax).toBe(-10.31);
  });

  it('captures the daily breakdown', () => {
    const csv = csvFile([
      row({ 'Order date': '11/05/2026', 'Sales (excl. tax)': 18.69, 'Total payout ': 13.46 }),
      row({ 'Order date': '11/05/2026', 'Sales (excl. tax)': 10.00, 'Total payout ':  7.00 }),
      row({ 'Order date': '12/05/2026', 'Sales (excl. tax)': 25.00, 'Total payout ': 18.00 }),
    ]);
    const r = parseUemPayoutCsv(csv);
    const days = r.groups[0].payout.dailyBreakdown!;
    expect(days).toHaveLength(2);
    expect(days[0].date).toBe('2026-05-11');
    expect(days[0].sales).toBe(28.69);
    expect(days[0].totalPayout).toBe(20.46);
    expect(days[1].date).toBe('2026-05-12');
    expect(days[1].sales).toBe(25.00);
    expect(days[1].totalPayout).toBe(18.00);
  });

  it('falls back to Tuesday-after when Payout date is blank', () => {
    const csv = csvFile([row({ 'Payout date': '' })]);
    const r = parseUemPayoutCsv(csv);
    // 2026-05-11..2026-05-17 → Tuesday after = 2026-05-19
    expect(r.groups[0].payout.settlementDate).toBe('2026-05-19');
  });

  it('surfaces all distinct shop names + date range', () => {
    const csv = csvFile([
      row({ 'Shop name': 'CAO Bakery & Cafe (Quail Roost)', 'Order date': '05/05/2026' }),
      row({ 'Shop name': 'CAO Bakery & Cafe (Hollywood)',  'Order date': '11/05/2026' }),
      row({ 'Shop name': 'Cao Bakery & Cafe (Bird Rd)',    'Order date': '15/05/2026' }),
    ]);
    const r = parseUemPayoutCsv(csv);
    expect(r.shopNames).toEqual([
      'CAO Bakery & Cafe (Hollywood)',
      'CAO Bakery & Cafe (Quail Roost)',
      'Cao Bakery & Cafe (Bird Rd)',
    ].sort());
    expect(r.dateRange.earliestISO).toBe('2026-05-05');
    expect(r.dateRange.latestISO).toBe('2026-05-15');
  });
});

// ─── Real-file smoke test (skips if download not present) ────────────────

const REAL_FILE = '/Users/travisdayton/Downloads/e8940f39-3e54-4997-82cd-0915a04d9a02-united_states.csv';

describe.skipIf(!existsSync(REAL_FILE))('parseUemPayoutCsv — real CSV', () => {
  it('parses the operator-supplied export without errors', () => {
    const buf = readFileSync(REAL_FILE);
    const r = parseUemPayoutCsv(buf);
    expect(r.groups.length).toBeGreaterThan(0);
    expect(r.shopNames.length).toBeGreaterThanOrEqual(18);
    // The conversation that produced this file showed 18 distinct CAO
    // restaurants. Pin that as a regression check.
    expect(r.shopNames.filter(s => /^Cao Bakery|^CAO Bakery/i.test(s)).length).toBeGreaterThanOrEqual(18);
  });

  it('Quail Roost totals match the hand-computed values', () => {
    const buf = readFileSync(REAL_FILE);
    const r = parseUemPayoutCsv(buf);
    const qr = r.groups.filter(g => /Quail Roost/i.test(g.shopName));
    // The file covers 5/11..5/15 → one pay period (5/11..5/17) with the
    // weekend missing.
    expect(qr).toHaveLength(1);
    const g = qr[0];
    expect(g.orderCount).toBe(66);
    // Pinned from the hand-computed table earlier in the design session.
    expect(g.payout.totalPayout).toBeCloseTo(774.35, 2);
    expect(g.payout.uberFees).toBeCloseTo(-296.35, 2);
    expect(g.payout.marketplaceFacilitatorTax).toBeCloseTo(-83.71, 2);
    expect(g.payout.netOrderErrorAdjustments).toBeCloseTo(-21.07, 2);
    expect(g.payout.marketing).toBeCloseTo(-144.96, 2);
    // The algebra: sales + adjustments = total payout, to the cent.
    const reconstructed = g.payout.earnings + g.payout.taxOnEarnings
      + g.payout.netOrderErrorAdjustments
      + g.payout.uberFees
      + g.payout.marketing
      + g.payout.marketplaceFacilitatorTax;
    expect(reconstructed).toBeCloseTo(g.payout.totalPayout, 2);
  });
});

// ─── Header schema validator ─────────────────────────────────────────────

describe('validateUemPayoutCsvHeader', () => {
  it('accepts a real UEM payout export header', () => {
    const csv = csvFile([row()]);
    const v   = validateUemPayoutCsvHeader(csv);
    expect(v.ok).toBe(true);
    expect(v.missingColumns).toEqual([]);
    expect(v.appearsToBeUem).toBe(true);
  });

  it('accepts the header even with a BOM prefix', () => {
    // csvFile() already adds a BOM. Verify explicitly.
    const csv = `﻿${HEADER}\n${row()}\n`;
    expect(validateUemPayoutCsvHeader(csv).ok).toBe(true);
  });

  it('accepts CRLF line endings', () => {
    const csv = `${HEADER}\r\n${row()}\r\n`;
    expect(validateUemPayoutCsvHeader(csv).ok).toBe(true);
  });

  it('rejects a completely unrelated CSV (Customer export, etc.)', () => {
    const csv = `Name,Email,Status\nAlice,a@x,active\n`;
    const v   = validateUemPayoutCsvHeader(csv);
    expect(v.ok).toBe(false);
    expect(v.appearsToBeUem).toBe(false);
    expect(v.missingColumns.length).toBeGreaterThan(20);
  });

  it('rejects the UEM "inaccurate-orders" report (looks UEM-shaped but lacks fee columns)', () => {
    const inaccurate = `Shop name,Order ID,Workflow ID,Order date,Customer name,Issue type,Refund amount\n` +
                       `CAO Bakery & Cafe (Quail Roost),#X,uuid,11/05/2026,Test,Missing items,5.00\n`;
    const v = validateUemPayoutCsvHeader(inaccurate);
    expect(v.ok).toBe(false);
    expect(v.missingColumns).toContain('Total payout');
    expect(v.missingColumns).toContain('Marketplace Fee');
  });

  it('rejects empty input', () => {
    expect(validateUemPayoutCsvHeader('').ok).toBe(false);
    expect(validateUemPayoutCsvHeader('   \n\n').ok).toBe(false);
  });
});
