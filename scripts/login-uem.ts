#!/usr/bin/env tsx
// One-time UEM login → Playwright storage-state file.
//
// Opens a non-headless Chromium pointed at the UEM merchant dashboard,
// waits for the operator to log in (handling username/password + 2FA +
// any CAPTCHA the way a human does), then saves the resulting cookies
// to a file. That file is what the production graph loads via
// UBER_UEM_STORAGE_STATE_PATH.
//
// Run:
//   npx tsx scripts/login-uem.ts
//   npx tsx scripts/login-uem.ts --out /path/to/uem-storage.json
//
// Re-run when:
//   - The UEM session expires (graph runs start failing at fetch_uber_payout)
//   - UEM credentials change
//   - You add a new operator account
//
// In production (Cloud Run), the output file should be uploaded to Secret
// Manager and mounted as a file volume at $UBER_UEM_STORAGE_STATE_PATH.

import { chromium } from 'playwright';
import { mkdir, writeFile } from 'fs/promises';
import path from 'path';

const DEFAULT_OUT = path.join(process.cwd(), 'secrets', 'uem-storage.json');
const UEM_URL     = 'https://merchants.ubereats.com/manager/home';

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
  console.log('  UEM one-time login → Playwright storage-state file');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`  Output: ${out}`);
  console.log('  Opening Chromium pointed at merchants.ubereats.com …');
  console.log('  Log in normally (username/password + 2FA).');
  console.log('  When you see the UEM dashboard (Today\'s summary), come back');
  console.log('  here and press ENTER to save the session.');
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
  await page.goto(UEM_URL, { waitUntil: 'load', timeout: 120_000 }).catch(() => {});

  // Wait for the operator. We poll for ENTER on stdin instead of doing
  // anything clever — the operator is the only one who can complete 2FA.
  await new Promise<void>((resolve) => {
    process.stdout.write('\n  Press ENTER when logged in to save the session: ');
    process.stdin.resume();
    process.stdin.once('data', () => {
      process.stdin.pause();
      resolve();
    });
  });

  // Sanity check: did the operator actually land on a logged-in UEM page?
  const url = page.url();
  if (!/merchants\.ubereats\.com/i.test(url)) {
    console.error(`✗ Current page URL (${url}) doesn't look like UEM. Aborting without saving.`);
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

  const uemCookies = state.cookies.filter(c => /(ubereats|uber)\.com$/i.test(c.domain));
  console.log('');
  console.log(`✓ Saved ${state.cookies.length} cookies (${uemCookies.length} on uber.com / ubereats.com) → ${out}`);
  console.log('');
  console.log('  Next: set UBER_UEM_STORAGE_STATE_PATH=' + out);
  console.log('  Or for Cloud Run: upload to Secret Manager + mount as file volume.');
}

main().catch((err) => {
  console.error('login-uem failed:', err);
  process.exit(1);
});
