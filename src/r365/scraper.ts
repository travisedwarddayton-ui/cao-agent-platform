// R365 headless browser scraper
// Uses CSV Export (all 20 columns) — more reliable than DOM scraping
// Level-0 sync: backfills all historical data; incremental: latest page only

import { chromium, type Page } from 'playwright';
import { withR365Lock } from './lock.js';
import { parse as parseCsv } from 'csv-parse/sync';
import type { R365DailySalesResult, R365DailySalesRow } from './types.js';
import { saveR365Result, getLatestR365Result, appendR365Rows } from './store.js';
import { todayIsoEt } from '../toast/ingest.js';

/** Convert MM/DD/YYYY → YYYY-MM-DD. Returns empty string if unparseable. */
function toIsoDate(mmddyyyy: string): string {
  const m = mmddyyyy.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return '';
  return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
}

/** Convert Toast YYYYMMDD integer → YYYY-MM-DD string */
export function toastDateToIso(yyyymmdd: number): string {
  const s = String(yyyymmdd);
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

const R365_URL        = 'https://caobakerycafe.restaurant365.com';
const DAILY_SALES_URL = `${R365_URL}/react/sales-and-forecasting/daily-sales`;
const USERNAME        = process.env.R365_USERNAME || 'Travis';
const PASSWORD        = process.env.R365_PASSWORD || 'Ireneis110%sexy';

// R365 → Toast location name normalization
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
  'galloway':               'Galloway',
};

function normalizeLocation(raw: string): string {
  return LOCATION_MAP[raw.trim().toLowerCase()] ?? raw.trim();
}

// ─── Public API ───────────────────────────────────────────────────────────────

/** Read latest from MongoDB — instant, no browser */
export async function getLatestSales(): Promise<R365DailySalesResult | null> {
  return getLatestR365Result();
}

/**
 * Incremental sync — exports and stores the most recent data.
 * Called by Cloud Scheduler hourly.
 * Writes to both collections so both the snapshot and level-0 store stay current.
 * Retries once on failure.
 */
export async function runScrapeAndStore(): Promise<R365DailySalesResult> {
  if (_syncInProgress) {
    console.log('[r365] Sync already in progress, waiting for it...');
    return _syncInProgress;
  }
  _syncInProgress = _runScrapeAndStoreCore().finally(() => { _syncInProgress = null; });
  return _syncInProgress;
}

async function _runScrapeAndStoreCore(): Promise<R365DailySalesResult> {
  let result = await scrapeCSV();
  if (result.errors.length > 0 && result.rows.length === 0) {
    console.warn('[r365] First attempt failed, retrying in 5s...');
    await new Promise(r => setTimeout(r, 5000));
    result = await scrapeCSV();
  }
  if (result.rows.length > 0) {
    await saveR365Result(result);
    await appendR365Rows(result.rows);
    console.log(`[r365] Stored ${result.rows.length} rows (${result.reportDate})`);
  } else {
    console.warn('[r365] No rows stored. Errors:', result.errors);
  }
  return result;
}

/**
 * Level-0 sync — exports ALL historical data (26k+ rows) into MongoDB.
 * Run once to seed; agents always read from DB after that.
 */
export async function runLevel0Sync(): Promise<{ total: number; errors: string[] }> {
  console.log('[r365-l0] Starting level-0 full sync...');
  const result = await scrapeCSV(true); // true = no date filter
  if (result.rows.length > 0) {
    await appendR365Rows(result.rows);
    console.log(`[r365-l0] Synced ${result.rows.length} rows total`);
  }
  return { total: result.rows.length, errors: result.errors };
}

// ─── Core scraper ─────────────────────────────────────────────────────────────

// Deduplicates concurrent scrape+store calls — only one full sync at a time
let _syncInProgress: Promise<R365DailySalesResult> | null = null;
// Deduplicates concurrent scrape calls — only one browser at a time
let _scrapeInProgress: Promise<R365DailySalesResult> | null = null;

async function scrapeCSV(allHistory = false): Promise<R365DailySalesResult> {
  if (!allHistory && _scrapeInProgress) {
    console.log('[r365] Scrape already in progress, waiting for it...');
    return _scrapeInProgress;
  }
  const promise = _scrapeCSVCore(allHistory).finally(() => { _scrapeInProgress = null; });
  if (!allHistory) _scrapeInProgress = promise;
  return promise;
}

async function _scrapeCSVCore(allHistory = false): Promise<R365DailySalesResult> {
  // R365 mutex: serialize against /approve, preview/commit, probes, and
  // any other R365 Playwright session in this process. The 2026-05-13
  // Islamorada flake was this poller's CSV export racing against an
  // /approve call — both authenticated as the same R365 user, both
  // driving the legacy DSS grid. See src/r365/lock.ts.
  return withR365Lock(`scrape-csv${allHistory ? '-allHistory' : ''}`, async () => {
  const errors: string[] = [];
  let rows: R365DailySalesRow[] = [];
  const reportDate = todayIsoEt();

  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
    ],
  });

  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    acceptDownloads: true,
  });

  const page = await context.newPage();

  try {
    // ── Login ────────────────────────────────────────────────────────────────
    // Use 'commit' (response headers arrived) instead of 'domcontentloaded' so
    // we don't wait for R365's heavy SPA bundle before the login form appears.
    console.log('[r365] Logging in...');
    await page.goto(R365_URL, { waitUntil: 'commit', timeout: 120000 });
    await page.waitForSelector('input[type="password"]', { timeout: 120000 });
    await page.fill('input[type="text"], input[type="email"]', USERNAME);
    await page.fill('input[type="password"]', PASSWORD);
    await page.click('button[type="submit"]');
    await page.waitForURL('**/react/**', { timeout: 90000 });
    console.log('[r365] Logged in at:', page.url());

    // ── Navigate to daily sales ──────────────────────────────────────────────
    // Use 'commit' so we don't wait for full DOM load — R365 SPA can be slow to
    // fire DOMContentLoaded from Cloud Run. We wait for the Export button instead.
    await page.goto(DAILY_SALES_URL, { waitUntil: 'commit', timeout: 90000 });
    console.log('[r365] Daily sales page loaded:', page.url());
    // Wait for the Export button to appear — that's all we need for CSV export
    await page.waitForSelector('button:has-text("Export")', { timeout: 90000 }).catch(async () => {
      const title = await page.title().catch(() => 'unknown');
      const html = await page.evaluate(() => document.body?.innerHTML?.slice(0, 2000)).catch(() => '');
      console.error('[r365] Export button not found. Title:', title);
      console.error('[r365] Page HTML snippet:', html);
      throw new Error('R365 Export button not found');
    });
    await page.waitForTimeout(2000); // let the page fully settle

    // ── Enable all 20 columns (best-effort — skip if UI isn't ready) ─────────
    try {
      console.log('[r365] Enabling all columns...');
      await page.click('button:has-text("Columns")', { timeout: 10000 });
      await page.waitForTimeout(800);
      const showAll = page.getByRole('button', { name: 'Show all' });
      if (await showAll.isVisible({ timeout: 3000 }).catch(() => false)) {
        await showAll.click();
        await page.waitForTimeout(500);
      }
      await page.keyboard.press('Escape');
      await page.waitForTimeout(500);
    } catch (colErr: any) {
      console.warn('[r365] Could not enable all columns (non-fatal):', colErr.message.split('\n')[0]);
    }

    // ── Export CSV ───────────────────────────────────────────────────────────
    console.log('[r365] Exporting CSV...');
    const downloadPromise = page.waitForEvent('download', { timeout: 60000 });
    await page.click('button:has-text("Export")');
    const download = await downloadPromise;

    const csvBuffer = await download.createReadStream().then(stream => {
      return new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        stream.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        stream.on('end', () => resolve(Buffer.concat(chunks)));
        stream.on('error', reject);
      });
    });

    const csvText = csvBuffer.toString('utf-8').replace(/^\uFEFF/, ''); // strip BOM
    console.log(`[r365] CSV size: ${csvText.length} bytes`);

    // ── Parse CSV ────────────────────────────────────────────────────────────
    const records: Record<string, string>[] = parseCsv(csvText, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
    });

    console.log(`[r365] CSV rows: ${records.length}`);

    const cutoff = allHistory ? null : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    for (const r of records) {
      const rawDate = r['Date'] || '';
      // Normalize MM/DD/YYYY → YYYY-MM-DD so string comparisons sort correctly
      const dateStr = toIsoDate(rawDate);
      if (cutoff && dateStr) {
        if (dateStr < cutoff.toISOString().slice(0, 10)) continue;
      }

      rows.push({
        status:       r['Status'] || '',
        location:     normalizeLocation(r['Location'] || ''),
        name:         r['Name'] || '',
        date:         dateStr,
        netSales:     parseNum(r['Net Sales']),
        laborCost:    parseNum(r['Total Labor $']),
        laborHours:   parseNum(r['Total Labor Hours']),
        laborPct:     parseNum(r['Labor %']),
        totalDeposit: parseNum(r['Total Deposit']),
        overShort:    parseNum(r['Over/Short']),
        guestCount:   parseNum(r['Guest Count']),
        createdBy:    r['Created By'] || '',
        createdOn:    r['Created On'] || '',
        modifiedBy:   r['Modified By'] || '',
        modifiedOn:   r['Modified On'] || '',
        completedBy:  r['Completed By'] || '',
        completedOn:  r['Completed On'] || '',
        approvedBy:   r['Approved By'] || '',
        approvedOn:   r['Approved On'] || '',
      });
    }

    console.log(`[r365] Parsed ${rows.length} rows${allHistory ? '' : ' (last 30 days)'}`);

  } catch (err: any) {
    errors.push(err.message);
    console.error('[r365] Scrape error:', err.message);
  } finally {
    await browser.close();
  }

  return {
    rows,
    fetchedAt:  new Date().toISOString(),
    reportDate,
    totalRows:  rows.length,
    errors,
  };
  }); // withR365Lock
}

function parseNum(s: string | undefined): number {
  if (!s) return 0;
  return parseFloat(s.replace(/[$,%\s]/g, '').replace(/\(([^)]+)\)/, '-$1')) || 0;
}

// ─── Context string for finance agent ────────────────────────────────────────

/**
 * Aggregate R365 rows into a context string for the finance agent.
 * windowStart / windowEnd are YYYY-MM-DD strings (ISO, sortable).
 * If omitted all rows in the result are included.
 */
export function buildR365ContextString(
  result: R365DailySalesResult,
  windowStart?: string,
  windowEnd?: string,
): string {
  if (result.rows.length === 0) {
    return `R365 data unavailable.${result.errors.length ? ' Error: ' + result.errors[0] : ''}`;
  }

  const byLoc: Record<string, { net: number; labor: number; laborHours: number; guests: number; days: Set<string> }> = {};
  for (const r of result.rows) {
    // Filter to the same date window as Toast when bounds are provided
    if (windowStart && r.date < windowStart) continue;
    if (windowEnd   && r.date > windowEnd)   continue;

    if (!byLoc[r.location]) byLoc[r.location] = { net: 0, labor: 0, laborHours: 0, guests: 0, days: new Set() };
    const agg = byLoc[r.location];
    agg.net         += r.netSales;
    agg.labor       += r.laborCost;
    agg.laborHours  += r.laborHours;
    agg.guests      += r.guestCount;
    agg.days.add(r.date);
  }

  const totalNet   = Object.values(byLoc).reduce((s, v) => s + v.net, 0);
  const totalLabor = Object.values(byLoc).reduce((s, v) => s + v.labor, 0);
  const totalGuest = Object.values(byLoc).reduce((s, v) => s + v.guests, 0);
  // Chain-wide labor % derived from totals, not average of daily %s
  const chainLaborPct = totalNet > 0 ? ((totalLabor / totalNet) * 100).toFixed(1) + '%' : 'N/A';

  const rangeLabel = windowStart && windowEnd ? `${windowStart}–${windowEnd}` : 'all available';

  return [
    `R365 DSS (${rangeLabel}, fetched ${result.fetchedAt}):`,
    `- Total net sales: $${totalNet.toFixed(2)} | Total guests: ${totalGuest} | Chain labor: ${chainLaborPct}`,
    'By location (net sales | guests | labor %):',
    ...Object.entries(byLoc)
      .sort((a, b) => b[1].net - a[1].net)
      .map(([loc, d]) => {
        // Derive labor % from period totals for this location
        const lp = d.net > 0 ? ((d.labor / d.net) * 100).toFixed(1) + '%' : 'N/A';
        return `  ${loc}: $${d.net.toFixed(2)} net | ${d.guests} guests | labor ${lp} (${d.days.size} days)`;
      }),
  ].join('\n');
}
