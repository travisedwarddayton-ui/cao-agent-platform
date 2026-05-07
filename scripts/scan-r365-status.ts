// Pull the R365 DSS grid once and dump EVERY row's ApprovalStatus + Status,
// no date filter. Tells us authoritatively what R365's UI is showing right
// now — independent of Mongo cache, independent of fetchDSSStatusMap's
// date matching. Used to verify whether locations like Quail Roost have
// in-progress rows we might be missing.

import 'dotenv/config';
import { chromium } from 'playwright';
import { r365Login } from '../src/reconciliation/dss-workflow.js';

async function main(): Promise<void> {
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
  });
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await ctx.newPage();

  try {
    await r365Login(page);
    console.log('[scan] logged in\n');

    // Capture EVERY GridSourceRequest body via the same route+waitForResponse
    // pattern fetchDSSStatusMap uses internally.
    const captured: any[] = [];
    const gridBodies: string[] = [];
    const handler = async (route: any) => {
      try {
        const resp = await route.fetch();
        const text: string = await resp.text();
        gridBodies.push(text);
        await route.fulfill({ response: resp });
      } catch {
        await route.continue().catch(() => {});
      }
    };
    await page.route('**/ServiceStack/GridSourceRequest', handler);

    const gridResponsePromise = page.waitForResponse(
      (resp: any) => resp.url().includes('GridSourceRequest'),
      { timeout: 30_000 },
    ).catch(() => null);

    await page.goto('https://caobakerycafe.restaurant365.com/react/sales-and-forecasting/legacy/DailySalesSummary', {
      waitUntil: 'commit', timeout: 60_000,
    });
    await gridResponsePromise;
    await page.waitForTimeout(2_000);
    await page.unroute('**/ServiceStack/GridSourceRequest', handler).catch(() => {});

    for (const text of gridBodies) {
      try {
        const parsed = JSON.parse(text);
        const rows = Array.isArray(parsed) ? parsed
                   : Array.isArray(parsed?.results) ? parsed.results
                   : Array.isArray(parsed?.Results) ? parsed.Results
                   : [];
        captured.push(...rows);
      } catch {}
    }

    console.log(`[scan] captured ${captured.length} total rows from grid\n`);

    if (captured.length === 0) {
      console.error('grid scrape returned 0 rows — UI may have a default filter or page did not load');
      process.exit(1);
    }

    // Group by location + ApprovalStatus
    const byLocStatus: Record<string, Record<string, number>> = {};
    const inProgress: Array<{ loc: string; date: string; appr: string; status: string; net: number; deposit: number; overShort: number }> = [];

    for (const r of captured) {
      const loc = String(r.Location ?? r.location ?? '?');
      const appr = String(r.ApprovalStatus ?? r.approvalStatus ?? '?');
      const status = String(r.Status ?? r.status ?? '?');
      byLocStatus[loc] ??= {};
      byLocStatus[loc][appr] = (byLocStatus[loc][appr] ?? 0) + 1;

      if (appr.toLowerCase() === 'unapproved') {
        inProgress.push({
          loc,
          date: String(r.Date ?? r.date ?? r.Name ?? r.name ?? '?'),
          appr,
          status,
          net: Number(r.NetSales ?? r.netSales ?? 0),
          deposit: Number(r.TotalDeposit ?? r.totalDeposit ?? 0),
          overShort: Number(r.OverShort ?? r.overShort ?? 0),
        });
      }
    }

    console.log('=== ApprovalStatus counts per location ===');
    for (const [loc, counts] of Object.entries(byLocStatus).sort()) {
      const parts = Object.entries(counts).map(([s, n]) => `${s}=${n}`).join('  ');
      console.log(`  ${loc.padEnd(22)} ${parts}`);
    }

    console.log(`\n=== ALL Unapproved rows (n=${inProgress.length}) ===`);
    inProgress.sort((a, b) => a.loc.localeCompare(b.loc) || a.date.localeCompare(b.date));
    for (const r of inProgress) {
      console.log(
        `  ${r.loc.padEnd(22)} ${String(r.date).slice(0, 30).padEnd(30)} ` +
        `appr=${r.appr.padEnd(12)} status=${r.status.padEnd(12)} ` +
        `net=$${r.net.toFixed(0).padStart(6)} deposit=$${r.deposit.toFixed(0).padStart(5)} o/s=$${r.overShort.toFixed(0).padStart(5)}`,
      );
    }

    console.log(`\n=== Candidates (Unapproved AND deposit > 0) ===`);
    const candidates = inProgress.filter(r => r.deposit > 0);
    if (candidates.length === 0) {
      console.log('  (none — every Unapproved row has deposit=$0, meaning Phase-1 deposit save has not run for them)');
    } else {
      for (const r of candidates) console.log(`  ${r.loc.padEnd(22)} ${String(r.date).slice(0, 30)}  net=$${r.net.toFixed(0)} deposit=$${r.deposit.toFixed(0)}`);
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch(e => { console.error('FATAL:', e.message ?? e); process.exit(1); });
