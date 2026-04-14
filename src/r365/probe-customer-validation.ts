// Probe: Flash Validation report scraper — 10 locations × 1 date
// Run with: npx tsx src/r365/probe-customer-validation.ts
// Output: probe-results.json in project root

import { chromium } from 'playwright';
import { writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import https from 'https';
import dotenv from 'dotenv';
dotenv.config({ override: true });

const __dirname = dirname(fileURLToPath(import.meta.url));

const R365_BASE    = 'https://caobakerycafe.restaurant365.com';
const REPORTS_BASE = 'https://na01reports.restaurant365.com';
const MASS_DSS_URL = `${R365_BASE}/#/form/MassDSSForm/00000000-0000-0000-0000-000000000000`;
const USERNAME     = process.env.R365_USERNAME || 'Travis';
const PASSWORD     = process.env.R365_PASSWORD || 'Ireneis110%sexy';
const DATABASE     = 'caobakerycafe';
const USER_GUID    = 'b0c1b456-c561-4869-b044-ee493814437a';

// Date to probe — use a recent date known to have approved DSS data
const PROBE_DATE   = '04/07/2026';  // Monday — more likely to have approved DSS data
const PROBE_LIMIT  = 10;

interface Location {
  guid:   string;
  name:   string;
  number: string;
}

interface ReportRow {
  label:  string;
  count:  number | null;
  amount: number;
}

interface ProbeResult {
  location:     string;
  locationGuid: string;
  date:         string;
  url:          string;
  status:       'ok' | 'empty' | 'error';
  error?:       string;
  payments:     ReportRow[];
  salesCategories: ReportRow[];
  totals: {
    paymentsTotal:    number;
    categoriesTotal:  number;
  };
}

function buildFlashUrl(locationGuid: string, date: string, format = 'CSV'): string {
  // Use /ReportServer? directly (not /Pages/ReportViewer.aspx) — avoids redirect
  return [
    `${REPORTS_BASE}/ReportServer`,
    `?/NA01/DSS+Validation`,
    `&rs:Command=Render`,
    `&rs:Format=${format}`,
    `&FilterBy=Location`,
    `&Database=${DATABASE}`,
    `&User=${USER_GUID}`,
    `&Filter=${locationGuid}`,
    `&Start=${date}`,
    `&End=${date}`,
    `&rs:ParameterLanguage=en-US`,
  ].join('');
}

/** Fetch a URL directly using Node https, passing browser session cookies */
function fetchWithCookies(url: string, cookieHeader: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'Cookie':     cookieHeader,
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept':     'text/html,application/xhtml+xml,application/xml,text/csv,*/*',
      },
    }, (res) => {
      // Follow redirects
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        fetchWithCookies(res.headers.location, cookieHeader).then(resolve).catch(reject);
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end',  () => resolve(Buffer.concat(chunks).toString('utf-8').replace(/^\uFEFF/, '')));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

function parseAmount(s: string): number {
  return parseFloat(s.replace(/[$,\s]/g, '').replace(/\(([^)]+)\)/, '-$1')) || 0;
}

async function run() {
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
    viewport:        { width: 1440, height: 900 },
    userAgent:       'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    acceptDownloads: true,
  });

  const page = await context.newPage();

  try {
    // ── Login ────────────────────────────────────────────────────────────────
    console.log('[probe] Logging in...');
    await page.goto(R365_BASE, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('input[type="password"]', { timeout: 30000 });
    await page.fill('input[type="text"], input[type="email"]', USERNAME);
    await page.fill('input[type="password"]', PASSWORD);
    await page.click('button[type="submit"]');
    await page.waitForURL('**/react/**', { timeout: 60000 });
    console.log('[probe] Logged in');

    // ── Get location GUIDs from GetLocations API ──────────────────────────────
    const locations: Location[] = [];

    const locPromise = new Promise<void>((resolve) => {
      const handler = async (response: any) => {
        if (!response.url().includes('GetLocations')) return;
        if (response.status() !== 200) return;
        try {
          const data = await response.json();
          const arr  = Array.isArray(data) ? data : [];
          for (const loc of arr) {
            if (loc.locationId && loc.label) {
              locations.push({
                guid:   loc.locationId,
                name:   loc.label,
                number: loc.locationNumber || '',
              });
            }
          }
          console.log(`[probe] GetLocations: ${locations.length} locations`);
          page.off('response', handler);
          resolve();
        } catch {}
      };
      page.on('response', handler);
      // Resolve after 15s even if GetLocations never fires
      setTimeout(resolve, 15000);
    });

    console.log('[probe] Navigating to MassDSSForm to trigger GetLocations...');
    await page.goto(MASS_DSS_URL, { waitUntil: 'commit', timeout: 60000 });
    await locPromise;

    if (locations.length === 0) {
      throw new Error('GetLocations did not fire — cannot get location GUIDs');
    }

    console.log('[probe] Locations:');
    for (const l of locations) {
      console.log(`  ${l.number.padStart(2)} ${l.name.padEnd(20)} ${l.guid}`);
    }

    // ── Phase 1: warm up SSRS session via HTML4.0 for the first location ────────
    // fetchWithCookies fails with 500 if SSRS hasn't established its own session
    // cookie yet. Navigate once with the browser to set it, then re-extract cookies.
    const firstLoc  = locations[0];
    const warmupUrl = buildFlashUrl(firstLoc.guid, PROBE_DATE, 'HTML4.0');
    console.log('[probe] Warming up SSRS session via HTML4.0...');
    await page.goto(warmupUrl, { waitUntil: 'networkidle', timeout: 120000 }).catch(() => {});
    console.log('[probe] SSRS session warm-up complete');

    // Re-extract cookies — now includes SSRS session cookie from na01reports domain
    const allCookiesAfterSSRS   = await context.cookies();
    const cookieHeader = allCookiesAfterSSRS.map(c => `${c.name}=${c.value}`).join('; ');
    console.log(`[probe] Extracted ${allCookiesAfterSSRS.length} cookies (incl SSRS session)`);

    // ── Probe up to PROBE_LIMIT locations via direct HTTP ────────────────────
    const candidates = locations.slice(0, PROBE_LIMIT);
    const results: ProbeResult[] = [];

    for (const loc of candidates) {
      const url = buildFlashUrl(loc.guid, PROBE_DATE);
      console.log(`\n[probe] ${loc.name} (${PROBE_DATE})...`);

      const result: ProbeResult = {
        location:        loc.name,
        locationGuid:    loc.guid,
        date:            PROBE_DATE,
        url,
        status:          'error',
        payments:        [],
        salesCategories: [],
        totals:          { paymentsTotal: 0, categoriesTotal: 0 },
      };

      try {
        const csvText = await fetchWithCookies(url, cookieHeader);
        console.log(`  CSV: ${csvText.length} bytes`);
        if (result.location === candidates[0].name) {
          console.log(`  [debug] raw CSV:\n${csvText.slice(0, 1500)}`);
        }

        // ── Parse CSV ────────────────────────────────────────────────────────
        // SSRS CSV format: rows look like "Label","Count","$Amount"
        // Two sections separated by blank lines or a "Totals" row.
        const parseCSV = (raw: string): ReportRow[] => {
          const rows: ReportRow[] = [];
          for (const line of raw.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            // Strip quotes and split by comma (simple — no embedded commas expected in labels)
            const cells = trimmed.split(',').map(c => c.replace(/^"|"$/g, '').trim());
            const label  = cells[0];
            if (!label) continue;
            if (/^(totals?|flash validation|powered by|textbox|integration version)/i.test(label)) continue;

            // 3-col: label, count, amount
            if (cells.length >= 3 && /^\$[\d,]+\.\d{2}$/.test(cells[2])) {
              rows.push({ label, count: parseInt(cells[1]) || null, amount: parseAmount(cells[2]) });
            // 2-col: label, amount
            } else if (cells.length >= 2 && /^\$[\d,]+\.\d{2}$/.test(cells[1])) {
              rows.push({ label, count: null, amount: parseAmount(cells[1]) });
            }
          }
          return rows;
        };

        // Split into two sections at the first "Totals" row
        const csvLines   = csvText.split('\n');
        const totalsIdx  = csvLines.findIndex(l => /^"?totals?"?/i.test(l.trim()));

        if (totalsIdx > 0) {
          result.payments        = parseCSV(csvLines.slice(0, totalsIdx).join('\n'));
          result.salesCategories = parseCSV(csvLines.slice(totalsIdx + 1).join('\n'));
        } else {
          result.payments = parseCSV(csvText);
        }

        result.totals.paymentsTotal   = result.payments.reduce((s, r) => s + r.amount, 0);
        result.totals.categoriesTotal = result.salesCategories.reduce((s, r) => s + r.amount, 0);

        result.status = result.payments.length > 0 || result.salesCategories.length > 0
          ? 'ok' : 'empty';

        console.log(`  payments: ${result.payments.length} rows | categories: ${result.salesCategories.length} rows`);
        console.log(`  payments total: $${result.totals.paymentsTotal.toFixed(2)} | categories total: $${result.totals.categoriesTotal.toFixed(2)}`);

      } catch (err: any) {
        result.error = err.message.split('\n')[0];
        console.log(`  ERROR: ${result.error}`);
      }

      results.push(result);
    }

    // ── Save JSON ──────────────────────────────────────────────────────────────
    const output = {
      probeDate:  PROBE_DATE,
      runAt:      new Date().toISOString(),
      count:      results.length,
      ok:         results.filter(r => r.status === 'ok').length,
      empty:      results.filter(r => r.status === 'empty').length,
      errors:     results.filter(r => r.status === 'error').length,
      results,
    };

    const outPath = join(__dirname, '../../probe-results.json');
    writeFileSync(outPath, JSON.stringify(output, null, 2));
    console.log(`\n[probe] Saved → ${outPath}`);
    console.log(`[probe] ${output.ok} ok / ${output.empty} empty / ${output.errors} errors`);

  } finally {
    await browser.close();
  }
}

run().catch(err => {
  console.error('[probe] Fatal:', err.message);
  process.exit(1);
});
