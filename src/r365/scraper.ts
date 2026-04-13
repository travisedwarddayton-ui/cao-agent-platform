// R365 headless browser scraper
// Logs into caobakerycafe.restaurant365.com and extracts daily sales data
// Uses Playwright with bundled Chromium (works on Cloud Run)

import { chromium } from 'playwright';
import type { R365DailySalesResult, R365DailySalesRow } from './types.js';
import { saveR365Result, getLatestR365Result } from './store.js';

const R365_URL = 'https://caobakerycafe.restaurant365.com';
const DAILY_SALES_PATH = '/react/sales-and-forecasting/daily-sales';
const USERNAME = process.env.R365_USERNAME || 'Travis';
const PASSWORD = process.env.R365_PASSWORD || 'Ireneis110%sexy';

/**
 * Read from MongoDB (instant — no browser).
 * Call this from the finance agent context injection.
 */
export async function getLatestSales(): Promise<R365DailySalesResult | null> {
  return getLatestR365Result();
}

/**
 * Run a full scrape and persist to MongoDB.
 * Called by POST /api/r365/sync on a Cloud Scheduler schedule — never inline per request.
 */
export async function runScrapeAndStore(): Promise<R365DailySalesResult> {
  const result = await scrapeR365();
  if (result.rows.length > 0) {
    await saveR365Result(result);
    console.log(`[r365] Stored ${result.rows.length} rows for ${result.reportDate}`);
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
    // ── Step 1: Navigate to login ──────────────────────────────────────────
    console.log('[r365] Navigating to login...');
    await page.goto(`${R365_URL}/`, { waitUntil: 'networkidle', timeout: 30000 });

    // ── Step 2: Fill login form ────────────────────────────────────────────
    // R365 uses a standard username/password form
    const usernameSelector = 'input[name="username"], input[id="username"], input[type="text"][placeholder*="user" i], input[type="email"]';
    const passwordSelector = 'input[name="password"], input[id="password"], input[type="password"]';

    await page.waitForSelector(passwordSelector, { timeout: 15000 });

    // Clear and fill username
    const usernameField = await page.$(usernameSelector);
    if (usernameField) {
      await usernameField.click({ clickCount: 3 });
      await usernameField.type(USERNAME, { delay: 50 });
    }

    // Clear and fill password
    const passwordField = await page.$(passwordSelector);
    if (passwordField) {
      await passwordField.click({ clickCount: 3 });
      await passwordField.type(PASSWORD, { delay: 50 });
    }

    // Submit
    const submitBtn = await page.$('button[type="submit"], input[type="submit"], button:has-text("Sign in"), button:has-text("Login"), button:has-text("Log in")');
    if (submitBtn) {
      await submitBtn.click();
    } else {
      await page.keyboard.press('Enter');
    }

    console.log('[r365] Waiting for post-login navigation...');
    await page.waitForNavigation({ waitUntil: 'networkidle', timeout: 30000 });

    // Check for login errors
    const errorText = await page.$eval(
      '[class*="error" i], [class*="alert" i], [role="alert"]',
      el => el.textContent?.trim() ?? '',
    ).catch(() => '');
    if (errorText && errorText.length < 200) {
      errors.push(`Login error: ${errorText}`);
    }

    // ── Step 3: Navigate to daily sales ───────────────────────────────────
    console.log('[r365] Navigating to daily sales...');
    await page.goto(`${R365_URL}${DAILY_SALES_PATH}`, { waitUntil: 'networkidle', timeout: 30000 });

    // Wait for the data table / grid to appear
    const gridSelector = 'table, [class*="grid" i], [class*="datagrid" i], [class*="ag-root" i], [role="grid"]';
    await page.waitForSelector(gridSelector, { timeout: 20000 });

    // Small extra wait for React to finish rendering data
    await page.waitForTimeout(2000);

    // ── Step 4: Extract table data ─────────────────────────────────────────
    console.log('[r365] Extracting table data...');
    const extracted = await page.evaluate(() => {
      const results: any[] = [];

      // Try standard HTML table first
      const tables = document.querySelectorAll('table');
      for (const table of tables) {
        const headers: string[] = [];
        const headerCells = table.querySelectorAll('thead th, thead td');
        headerCells.forEach(th => headers.push(th.textContent?.trim().toLowerCase() ?? ''));

        if (headers.length === 0) continue;

        const rows = table.querySelectorAll('tbody tr');
        rows.forEach(tr => {
          const cells = tr.querySelectorAll('td');
          if (cells.length < 3) return;
          const row: Record<string, string> = {};
          cells.forEach((td, i) => {
            if (headers[i]) row[headers[i]] = td.textContent?.trim() ?? '';
          });
          results.push(row);
        });
        if (results.length > 0) break;
      }

      // Fallback: try ag-Grid rows (R365 uses ag-Grid)
      if (results.length === 0) {
        const agHeaders: string[] = [];
        document.querySelectorAll('.ag-header-cell-text').forEach(el => {
          agHeaders.push(el.textContent?.trim().toLowerCase() ?? '');
        });

        document.querySelectorAll('.ag-row').forEach(row => {
          const cells = row.querySelectorAll('.ag-cell');
          if (cells.length < 3) return;
          const rowData: Record<string, string> = {};
          cells.forEach((cell, i) => {
            const colId = cell.getAttribute('col-id') || agHeaders[i] || `col_${i}`;
            rowData[colId] = cell.textContent?.trim() ?? '';
          });
          results.push(rowData);
        });
      }

      return results;
    });

    // ── Step 5: Parse extracted rows ───────────────────────────────────────
    for (const raw of extracted) {
      const row = parseRow(raw);
      if (row) rows.push(row);
    }

    if (rows.length === 0) {
      // Capture page source for debugging
      const pageText = await page.evaluate(() => document.body.innerText.slice(0, 2000));
      errors.push(`No data rows found. Page snippet: ${pageText}`);
      console.warn('[r365] No rows extracted. Raw sample:', extracted.slice(0, 3));
    } else {
      console.log(`[r365] Extracted ${rows.length} rows`);
    }

  } catch (err: any) {
    errors.push(err.message);
    console.error('[r365] Scrape error:', err.message);
  } finally {
    await browser.close();
  }

  return { rows, fetchedAt: new Date().toISOString(), reportDate, errors };
}

function parseNumber(s: string | undefined): number {
  if (!s) return 0;
  return parseFloat(s.replace(/[$,%\s]/g, '')) || 0;
}

function parseRow(raw: Record<string, string>): R365DailySalesRow | null {
  // Normalize keys — R365 columns vary; match by substring
  const get = (keys: string[]): string => {
    for (const key of Object.keys(raw)) {
      if (keys.some(k => key.includes(k))) return raw[key] ?? '';
    }
    return '';
  };

  const location = get(['location', 'store', 'restaurant', 'site']);
  if (!location || location.toLowerCase() === 'total') return null;

  return {
    location,
    date:       get(['date', 'period', 'day']),
    netSales:   parseNumber(get(['net sale', 'net_sale', 'netsale'])),
    grossSales: parseNumber(get(['gross sale', 'gross_sale', 'grosssale', 'total sale'])),
    laborCost:  parseNumber(get(['labor cost', 'labor_cost', 'laborcost'])),
    laborPct:   parseNumber(get(['labor %', 'labor pct', 'labor_pct'])),
    guestCount: parseNumber(get(['guest', 'cover', 'pax'])),
    checkAvg:   parseNumber(get(['check avg', 'check_avg', 'avg check', 'avg_check'])),
    voids:      parseNumber(get(['void'])),
    discounts:  parseNumber(get(['discount'])),
    taxes:      parseNumber(get(['tax'])),
  };
}

/**
 * Summarize R365 data into a string for finance agent context injection.
 */
export function buildR365ContextString(result: R365DailySalesResult): string {
  if (result.rows.length === 0) {
    const errNote = result.errors.length > 0 ? ` Errors: ${result.errors.join('; ')}` : '';
    return `R365 daily sales data unavailable.${errNote}`;
  }

  const totalNetSales   = result.rows.reduce((s, r) => s + r.netSales, 0);
  const totalGuests     = result.rows.reduce((s, r) => s + r.guestCount, 0);
  const totalLaborCost  = result.rows.reduce((s, r) => s + r.laborCost, 0);
  const avgLaborPct     = totalNetSales > 0 ? (totalLaborCost / totalNetSales) * 100 : 0;

  const ranked = [...result.rows].sort((a, b) => b.netSales - a.netSales);

  const lines = [
    `R365 DAILY SALES — ${result.reportDate} (fetched ${result.fetchedAt}):`,
    `- Total net sales: $${totalNetSales.toFixed(2)}`,
    `- Total guests: ${totalGuests}`,
    `- Total labor cost: $${totalLaborCost.toFixed(2)} (${avgLaborPct.toFixed(1)}% of sales)`,
    '',
    'By location (ranked by net sales):',
    ...ranked.map(r =>
      `  ${r.location}: $${r.netSales.toFixed(2)} net | ${r.guestCount} guests | avg check $${r.checkAvg.toFixed(2)} | labor ${r.laborPct.toFixed(1)}%`
    ),
  ];

  return lines.join('\n');
}
