// R365 headless browser scraper
// Logs into caobakerycafe.restaurant365.com and extracts daily sales data
// URL: /react/sales-and-forecasting/daily-sales
// Table columns: Status | Location | Date | Attachments | Net Sales | Total Labor $ | Total Labor Hours | Labor % | Total Deposit | Over/Short | Guest Count

import { chromium } from 'playwright';
import type { R365DailySalesResult, R365DailySalesRow } from './types.js';
import { saveR365Result, getLatestR365Result } from './store.js';

const R365_URL        = 'https://caobakerycafe.restaurant365.com';
const DAILY_SALES_URL = `${R365_URL}/react/sales-and-forecasting/daily-sales`;
const USERNAME        = process.env.R365_USERNAME || 'Travis';
const PASSWORD        = process.env.R365_PASSWORD || 'Ireneis110%sexy';

// R365 location names → Toast location names
const LOCATION_MAP: Record<string, string> = {
  'town and country tampa': 'Tampa',
  'fort lauderdale':        'Ft Lauderdale',
  'south beach':            'Miami Beach',
  'north miami beach':      'N Miami Beach',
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
};

function normalizeLocation(raw: string): string {
  const key = raw.trim().toLowerCase();
  return LOCATION_MAP[key] || raw.trim();
}

export async function getLatestSales(): Promise<R365DailySalesResult | null> {
  return getLatestR365Result();
}

export async function runScrapeAndStore(): Promise<R365DailySalesResult> {
  const result = await scrapeR365();
  if (result.rows.length > 0) {
    await saveR365Result(result);
    console.log(`[r365] Stored ${result.rows.length} rows for ${result.reportDate}`);
  } else {
    console.warn('[r365] No rows extracted:', result.errors);
  }
  return result;
}

async function scrapeR365(): Promise<R365DailySalesResult> {
  const errors: string[] = [];
  const rows: R365DailySalesRow[] = [];
  const reportDate = new Date().toISOString().slice(0, 10);

  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });

  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });

  const page = await context.newPage();

  try {
    // ── Login ──────────────────────────────────────────────────────────────
    console.log('[r365] Navigating to login...');
    await page.goto(`${R365_URL}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('input[type="password"]', { timeout: 20000 });

    await page.fill('input[type="text"], input[type="email"]', USERNAME);
    await page.fill('input[type="password"]', PASSWORD);
    await page.click('button[type="submit"]');

    // Wait until we land back on restaurant365.com/react (past all OAuth redirects)
    console.log('[r365] Waiting for post-login redirect...');
    await page.waitForURL('**/react/**', { timeout: 30000 });
    console.log('[r365] Logged in, at:', page.url());

    // ── Navigate to daily sales ────────────────────────────────────────────
    console.log('[r365] Navigating to daily sales...');
    await page.goto(DAILY_SALES_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // Wait for the data table — we know it's a real <table> element
    console.log('[r365] Waiting for data table...');
    await page.waitForSelector('table tbody tr', { timeout: 45000 });
    // Extra settle time for all rows to render
    await page.waitForTimeout(2000);

    // ── Extract table ──────────────────────────────────────────────────────
    console.log('[r365] Extracting table data...');
    const extracted = await page.evaluate(() => {
      const table = document.querySelector('table');
      if (!table) return { headers: [], rows: [] };

      const headers = Array.from(table.querySelectorAll('thead th, thead [role="columnheader"]'))
        .map(th => th.textContent?.trim() ?? '');

      const dataRows = Array.from(table.querySelectorAll('tbody tr')).map(tr => {
        return Array.from(tr.querySelectorAll('td, [role="cell"]'))
          .map(td => td.textContent?.trim() ?? '');
      }).filter(r => r.length >= 4);

      return { headers, rows: dataRows };
    });

    console.log(`[r365] Headers: ${extracted.headers.join(' | ')}`);
    console.log(`[r365] Raw rows: ${extracted.rows.length}`);

    // Map column indices by header name
    const h = extracted.headers.map(s => s.toLowerCase());
    const col = (names: string[]): number =>
      h.findIndex(header => names.some(n => header.includes(n)));

    const iStatus   = col(['status']);
    const iLocation = col(['location']);
    const iDate     = col(['date']);
    const iNetSales = col(['net sales', 'net sale']);
    const iLaborDol = col(['total labor $', 'labor $', 'labor cost']);
    const iLaborHrs = col(['labor hours', 'labor hrs']);
    const iLaborPct = col(['labor %', 'labor%']);
    const iDeposit  = col(['deposit']);
    const iOverShrt = col(['over/short', 'over short']);
    const iGuests   = col(['guest count', 'guests', 'covers']);

    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    for (const cells of extracted.rows) {
      const locationRaw = iLocation >= 0 ? cells[iLocation] : '';
      if (!locationRaw || locationRaw.toLowerCase() === 'total') continue;

      const dateStr = iDate >= 0 ? cells[iDate] : '';
      // Filter to last 7 days
      if (dateStr) {
        const rowDate = new Date(dateStr);
        if (!isNaN(rowDate.getTime()) && rowDate < sevenDaysAgo) continue;
      }

      rows.push({
        location:   normalizeLocation(locationRaw),
        date:       dateStr,
        status:     iStatus >= 0 ? cells[iStatus] : '',
        netSales:   parseNum(iNetSales >= 0 ? cells[iNetSales] : ''),
        laborCost:  parseNum(iLaborDol >= 0 ? cells[iLaborDol] : ''),
        laborHours: parseNum(iLaborHrs >= 0 ? cells[iLaborHrs] : ''),
        laborPct:   parseNum(iLaborPct >= 0 ? cells[iLaborPct] : ''),
        deposit:    parseNum(iDeposit >= 0 ? cells[iDeposit] : ''),
        overShort:  parseNum(iOverShrt >= 0 ? cells[iOverShrt] : ''),
        guestCount: parseNum(iGuests >= 0 ? cells[iGuests] : ''),
      });
    }

    console.log(`[r365] Parsed ${rows.length} rows (last 7 days)`);

    if (rows.length === 0) {
      const snippet = await page.evaluate(() => document.body.innerText.slice(0, 500));
      errors.push(`No rows parsed. Page: ${snippet}`);
    }

  } catch (err: any) {
    errors.push(err.message);
    console.error('[r365] Scrape error:', err.message);
  } finally {
    await browser.close();
  }

  return { rows, fetchedAt: new Date().toISOString(), reportDate, errors };
}

function parseNum(s: string): number {
  if (!s) return 0;
  return parseFloat(s.replace(/[$,%\s]/g, '').replace(/[()]/g, '-')) || 0;
}

export function buildR365ContextString(result: R365DailySalesResult): string {
  if (result.rows.length === 0) {
    return `R365 data unavailable.${result.errors.length ? ' Error: ' + result.errors[0] : ''}`;
  }

  // Aggregate per location (sum across dates)
  const byLocation: Record<string, { netSales: number; laborCost: number; laborPct: number[]; guestCount: number; days: number }> = {};
  for (const r of result.rows) {
    if (!byLocation[r.location]) byLocation[r.location] = { netSales: 0, laborCost: 0, laborPct: [], guestCount: 0, days: 0 };
    byLocation[r.location].netSales   += r.netSales;
    byLocation[r.location].laborCost  += r.laborCost;
    byLocation[r.location].guestCount += r.guestCount;
    byLocation[r.location].days++;
    if (r.laborPct > 0) byLocation[r.location].laborPct.push(r.laborPct);
  }

  const totalNet   = Object.values(byLocation).reduce((s, v) => s + v.netSales, 0);
  const totalGuest = Object.values(byLocation).reduce((s, v) => s + v.guestCount, 0);

  const lines = [
    `R365 DAILY SALES (last 7 days, fetched ${result.fetchedAt}):`,
    `- Total net sales: $${totalNet.toFixed(2)}`,
    `- Total guests: ${totalGuest}`,
    '',
    'By location:',
    ...Object.entries(byLocation)
      .sort((a, b) => b[1].netSales - a[1].netSales)
      .map(([loc, d]) => {
        const avgLaborPct = d.laborPct.length > 0 ? (d.laborPct.reduce((s, v) => s + v, 0) / d.laborPct.length).toFixed(1) + '%' : 'N/A';
        return `  ${loc}: $${d.netSales.toFixed(2)} net | ${d.guestCount} guests | labor ${avgLaborPct}`;
      }),
  ];
  return lines.join('\n');
}
