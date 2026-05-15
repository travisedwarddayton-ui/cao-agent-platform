#!/usr/bin/env tsx
// One-time R365 login → Playwright storage-state file.
//
// Opens a non-headless Chromium pointed at the CAO R365 instance, waits
// for the operator to log in (handling SSO + MFA + any CAPTCHA the way a
// human does), then saves the resulting cookies to a file. That file is
// what the production graph loads via UBER_R365_STORAGE_STATE_PATH —
// or, via the dashboard upload, directly into Mongo.
//
// Run:
//   npx tsx scripts/login-r365.ts
//   npx tsx scripts/login-r365.ts --out /path/to/r365-storage.json
//
// Re-run when:
//   - The R365 session expires (graph runs fail at open_bd_and_fetch_undeposited
//     with `r365_storage_state_*` or a sign-in-page redirect)
//   - R365 credentials change
//   - You add a new operator account
//
// Upload path:
//   curl -X POST https://<host>/api/uber-reconciliation/r365-storage-state/upload \
//        -H 'Cookie: <your dashboard session cookie>' \
//        -H 'Content-Type: application/json' \
//        --data @secrets/r365-storage.json
//
// Or just drag-and-drop into the dashboard widget.

import { chromium } from 'playwright';
import { mkdir, writeFile } from 'fs/promises';
import path from 'path';

const DEFAULT_OUT = path.join(process.cwd(), 'secrets', 'r365-storage.json');
const R365_URL    = 'https://caobakerycafe.restaurant365.com/';

function parseArgs(): { out: string } {
  const argv = process.argv.slice(2);
  let out = DEFAULT_OUT;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out' && argv[i + 1]) {
      out = argv[i + 1];
      i += 1;
    }
  }
  return { out };
}

async function main(): Promise<void> {
  const { out } = parseArgs();
  await mkdir(path.dirname(out), { recursive: true });

  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('  R365 one-time login → Playwright storage-state file');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`  Output: ${out}`);
  console.log('  Opening Chromium pointed at caobakerycafe.restaurant365.com …');
  console.log('  Log in normally (SSO + MFA).');
  console.log('  When you see the R365 dashboard (home page with the side nav),');
  console.log('  come back here and press ENTER to save the session.');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

  const browser = await chromium.launch({
    headless: false,
    args: ['--disable-blink-features=AutomationControlled'],
  });
  const context = await browser.newContext({
    viewport:  { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();
  await page.goto(R365_URL, { waitUntil: 'load', timeout: 120_000 }).catch(() => {});

  // Wait for the operator. Poll stdin for ENTER — the operator is the
  // only one who can complete SSO + MFA.
  await new Promise<void>((resolve) => {
    process.stdout.write('\n  Press ENTER when logged in to save the session: ');
    process.stdin.resume();
    process.stdin.once('data', () => {
      process.stdin.pause();
      resolve();
    });
  });

  // Sanity check: did the operator actually land on a logged-in R365 page?
  const url = page.url();
  if (!/restaurant365\.com/i.test(url)) {
    console.error(`✗ Current page URL (${url}) doesn't look like R365. Aborting without saving.`);
    await browser.close();
    process.exit(1);
  }

  const state = await context.storageState();
  if (state.cookies.length === 0) {
    console.error('✗ Captured zero cookies — login did not complete. Aborting without saving.');
    await browser.close();
    process.exit(1);
  }

  await writeFile(out, JSON.stringify(state, null, 2));
  await browser.close();

  const r365Cookies = state.cookies.filter(c => /restaurant365\.com$/i.test(c.domain));
  console.log('');
  console.log(`✓ Saved ${state.cookies.length} cookies (${r365Cookies.length} on restaurant365.com) → ${out}`);
  console.log('');
  console.log('  Next: upload to the production dashboard. Either:');
  console.log('    A) Drag-and-drop on the dashboard');
  console.log(`    B) curl -X POST <host>/api/uber-reconciliation/r365-storage-state/upload \\`);
  console.log(`         -H 'Cookie: <your session cookie>' \\`);
  console.log(`         -H 'Content-Type: application/json' \\`);
  console.log(`         --data @${out}`);
}

main().catch((err) => {
  console.error('login-r365 failed:', err);
  process.exit(1);
});
