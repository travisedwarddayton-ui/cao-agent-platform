// One-time import: merge DailySalesSummary + Mass DSS export into r365_rows
// Run with: npx tsx src/r365/import-csv.ts
//
// Reads two CSV exports from ~/Downloads, merges on (location, date),
// backfills paidoutTotal + locationNumber, and calls appendR365Rows.

import { createReadStream } from 'fs';
import { createInterface } from 'readline';
import { join } from 'path';
import { homedir } from 'os';
import https from 'https';
import http from 'http';
import dotenv from 'dotenv';
dotenv.config({ override: true });

import type { R365DailySalesRow } from './types.js';

const SERVICE_URL = process.env.IMPORT_SERVICE_URL || 'https://cao-agents-we53kffunq-uc.a.run.app';
const SECRET      = process.env.INTERNAL_SECRET     || 'cao-admin-2026';

function postBatch(rows: R365DailySalesRow[]): Promise<{ imported: number }> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ rows });
    const url  = new URL('/api/admin/import-r365', SERVICE_URL);
    const lib  = url.protocol === 'https:' ? https : http;
    const req  = lib.request(url, {
      method: 'POST',
      headers: {
        'Content-Type':      'application/json',
        'Content-Length':    Buffer.byteLength(body),
        'x-internal-secret': SECRET,
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        try { resolve(JSON.parse(text)); } catch { reject(new Error(text)); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

const DSS_CSV    = join(homedir(), 'Downloads', 'DailySalesSummary_20260414.csv');
const EXPORT_CSV = join(homedir(), 'Downloads', 'export_4_14_2026.csv');

// Mirror of scraper.ts LOCATION_MAP — kept in sync manually
const LOCATION_MAP: Record<string, string> = {
  'town and country tampa': 'Tampa',
  'fort lauderdale':        'Ft Lauderdale',
  'south beach':            'Miami Beach',
  'north miami beach':      'N Miami Beach',
  'nmb':                    'N Miami Beach',
  'quail roost':            'Quail Roost',
  'bird road':              'Bird Road',
  'coral way':              'Coral Way',
  'kendall':                'Kendall',
  'hallandale':             'Hallandale',
  'hollywood':              'Hollywood',
  'miramar':                'Miramar',
  'pinecrest':              'Pinecrest',
  'islamorada':             'Islamorada',
  'flagler':                'Flagler',
  'sunset':                 'Sunset',
  'galloway':               'Bird Road',
};

function normalizeLocation(raw: string): string {
  return LOCATION_MAP[raw.trim().toLowerCase()] ?? raw.trim();
}

function parseNum(s: string | undefined): number {
  if (!s) return 0;
  return parseFloat(s.replace(/[$,%\s]/g, '').replace(/\(([^)]+)\)/, '-$1')) || 0;
}

/** MM/DD/YYYY → YYYY-MM-DD */
function toIsoDate(s: string): string {
  const m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!m) return '';
  return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
}

async function readCsv(path: string): Promise<Record<string, string>[]> {
  const rows: Record<string, string>[] = [];
  const rl = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  let headers: string[] = [];
  let first = true;
  for await (const line of rl) {
    if (first) {
      headers = line.replace(/^\uFEFF/, '').split(',').map(h => h.trim().replace(/^"|"$/g, ''));
      first = false;
      continue;
    }
    if (!line.trim()) continue;
    // Simple CSV split — values may be quoted; handle quoted commas
    const cells: string[] = [];
    let cur = '', inQ = false;
    for (const ch of line) {
      if (ch === '"') { inQ = !inQ; continue; }
      if (ch === ',' && !inQ) { cells.push(cur.trim()); cur = ''; continue; }
      cur += ch;
    }
    cells.push(cur.trim());
    const row: Record<string, string> = {};
    headers.forEach((h, i) => { row[h] = cells[i] ?? ''; });
    rows.push(row);
  }
  return rows;
}

async function run() {
  console.log('[import] Reading DailySalesSummary CSV...');
  const dssRows = await readCsv(DSS_CSV);
  console.log(`[import] ${dssRows.length} DSS rows`);

  console.log('[import] Reading export CSV...');
  const expRows = await readCsv(EXPORT_CSV);
  console.log(`[import] ${expRows.length} export rows`);

  // Index export rows by (normalized location, date)
  const expIndex = new Map<string, Record<string, string>>();
  for (const r of expRows) {
    const loc  = normalizeLocation(r['Location'] || '');
    const date = toIsoDate(r['Date'] || '');
    if (loc && date) expIndex.set(`${loc}|${date}`, r);
  }

  const merged: R365DailySalesRow[] = [];
  let matched = 0, unmatched = 0;

  for (const dss of dssRows) {
    const loc  = normalizeLocation(dss['Location'] || '');
    const date = toIsoDate(dss['Date'] || '');
    if (!loc || !date) continue;

    const exp = expIndex.get(`${loc}|${date}`);
    if (exp) matched++; else unmatched++;

    merged.push({
      status:         dss['Status'] || '',
      location:       loc,
      name:           dss['Name'] || '',
      date,
      netSales:       parseNum(dss['Net Sales']),
      laborCost:      parseNum(dss['Total Labor $']),
      laborHours:     parseNum(dss['Total Labor Hours']),
      laborPct:       parseNum(dss['Labor %']),
      totalDeposit:   parseNum(dss['Total Deposit']),
      overShort:      parseNum(dss['Over/Short']),
      guestCount:     parseNum(dss['Guest Count']),
      paidoutTotal:   exp ? parseNum(exp['PaidoutTotal']) : 0,
      locationNumber: exp ? (exp['LocationNumber'] || '') : '',
      createdBy:      dss['Created By'] || '',
      createdOn:      dss['Created On'] || '',
      modifiedBy:     dss['Modified By'] || '',
      modifiedOn:     dss['Modified On'] || '',
      completedBy:    dss['Completed By'] || '',
      completedOn:    dss['Completed On'] || '',
      approvedBy:     dss['Approved By'] || '',
      approvedOn:     dss['Approved On'] || '',
    });
  }

  console.log(`[import] Merged: ${merged.length} rows (${matched} matched export, ${unmatched} DSS-only)`);

  // POST in batches of 50 — Express default body limit is 100kb; 50 rows ≈ 12kb
  const BATCH = 50;
  for (let i = 0; i < merged.length; i += BATCH) {
    const slice = merged.slice(i, i + BATCH);
    const result = await postBatch(slice);
    console.log(`[import] ${Math.min(i + BATCH, merged.length)} / ${merged.length} — server: ${JSON.stringify(result)}`);
  }

  console.log('[import] Done.');
}

run().catch(err => {
  console.error('[import] Fatal:', err.message);
  process.exit(1);
});
