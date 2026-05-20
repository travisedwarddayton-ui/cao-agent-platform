// Login-only probe against the bakery R365 tenant. Calls the exact
// `r365Login` function the production DSS reconciliation graph calls and
// reports success/failure. No grid reads, no form opens, no writes.
//
// Usage:
//   npx tsx scripts/probe-r365-login.ts
//
// Env (optional — defaults baked into dss-workflow.ts for the CAO tenant):
//   R365_USERNAME, R365_PASSWORD

import 'dotenv/config';
import { chromium } from 'playwright';
import { r365Login } from '../src/reconciliation/dss-workflow.js';

async function main(): Promise<void> {
  const t0 = Date.now();
  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
    ],
  });
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await ctx.newPage();

  try {
    console.log('[probe-r365-login] starting r365Login()…');
    await r365Login(page);
    const finalUrl = page.url();
    const ms = Date.now() - t0;
    console.log(`[probe-r365-login] OK in ${ms}ms`);
    console.log(`[probe-r365-login] final URL: ${finalUrl}`);
    process.exitCode = 0;
  } catch (err: any) {
    const ms = Date.now() - t0;
    console.error(`[probe-r365-login] FAIL after ${ms}ms: ${err?.message ?? err}`);
    console.error(`[probe-r365-login] current URL: ${page.url()}`);
    process.exitCode = 1;
  } finally {
    await ctx.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

main().catch(err => {
  console.error('[probe-r365-login] uncaught:', err);
  process.exit(1);
});
