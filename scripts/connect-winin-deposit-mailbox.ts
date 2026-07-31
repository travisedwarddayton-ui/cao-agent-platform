// Drive the app's own Gmail OAuth flow as the deposit mailbox.
//
// WHY A SCRIPT AND NOT A HAND
// ───────────────────────────
// `winin_credentials` records the engineered path for this mailbox: raw IMAP is
// dead (Google turned off basic auth), so the ONLY route is the app's Gmail OAuth
// flow from a logged-in cao session. That has always meant a person at a browser,
// and on 2026-07-31 that person picked the wrong Google account and bound the
// money path to a personal inbox for three days.
//
// This is the same shape as scripts/login-r365.ts: a third party with no safe
// programmatic surface, driven once through a real browser. The difference is
// that R365 persists a storageState for later reuse, while here the artifact
// lands server-side — `oauth_tokens` gets a fresh refresh token, the account's
// `needsReauth` clears, and `maybe_bind_deposit_source` binds the deposit source
// because the address is in WININ_DEPOSIT_MAILBOX.
//
// SAFETY
// ──────
//   • Credentials come from the environment. Nothing is written to the repo.
//   • Runs on its OWN X display. NEVER :99 — that is the live IWCS/Citrix
//     display and touching it is a documented way to destroy a session that
//     then fails to rebuild (XVFB_KILL_DESTROYS_SESSION_20260728.md).
//   • Screenshots every step so a failed run is diagnosable without a rerun.
//   • Asserts the address it actually signed in as BEFORE reporting success. A
//     login that lands on the wrong account is the failure this exists to end,
//     so it is checked rather than assumed.
//
// Usage:
//   WININ_MAILBOX_EMAIL=... WININ_MAILBOX_PASSWORD=... \
//     xvfb-run -n 97 -s '-screen 0 1400x1000x24' npx tsx scripts/connect-winin-deposit-mailbox.ts

import { chromium, type Page } from 'playwright';
import { promises as fs } from 'fs';

const APP   = process.env.CAO_BASE_URL || 'https://cao.realtimedata.ai';
const EMAIL = process.env.WININ_MAILBOX_EMAIL || '';
const PASS  = process.env.WININ_MAILBOX_PASSWORD || '';
const SHOTS = process.env.WININ_OAUTH_SHOT_DIR || '/tmp/winin-oauth';

let step = 0;
async function shot(page: Page, name: string) {
  step += 1;
  const path = `${SHOTS}/${String(step).padStart(2, '0')}-${name}.png`;
  await page.screenshot({ path, fullPage: false }).catch(() => {});
  console.log(`  [shot] ${path}  url=${page.url().slice(0, 110)}`);
}

/** Click the first control that matches any of these labels. Google reorders and
 *  renames these constantly, so try several and never hard-fail on a miss. */
async function clickAny(page: Page, labels: string[], timeoutMs = 6000): Promise<boolean> {
  for (const label of labels) {
    const btn = page.getByRole('button', { name: new RegExp(label, 'i') })
      .or(page.getByRole('link', { name: new RegExp(label, 'i') }));
    try {
      await btn.first().click({ timeout: timeoutMs });
      console.log(`  [click] "${label}"`);
      await page.waitForTimeout(1500);
      return true;
    } catch { /* try the next label */ }
  }
  return false;
}

async function main() {
  if (!EMAIL || !PASS) {
    throw new Error('WININ_MAILBOX_EMAIL and WININ_MAILBOX_PASSWORD must be set (see the winin_credentials ledger)');
  }
  await fs.mkdir(SHOTS, { recursive: true });

  // Headed, real Chromium. Google refuses the headless shell outright with
  // "this browser or app may not be secure", so the virtual display is not a
  // convenience here, it is the requirement.
  const browser = await chromium.launch({
    headless: false,
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--window-size=1400,1000'],
  });
  const ctx = await browser.newContext({
    viewport: { width: 1400, height: 1000 },
    locale: 'en-US',
  });
  const page = await ctx.newPage();

  try {
    console.log(`→ ${APP}/auth/login  (redirects to Google, prompt=consent select_account)`);
    await page.goto(`${APP}/auth/login`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForTimeout(2500);
    await shot(page, 'google-landing');

    // select_account can open a chooser rather than the email box.
    const useAnother = page.getByText(/use another account/i).first();
    if (await useAnother.isVisible({ timeout: 4000 }).catch(() => false)) {
      await useAnother.click();
      await page.waitForTimeout(2000);
      await shot(page, 'chooser-use-another');
    }

    console.log(`→ identifier: ${EMAIL}`);
    const id = page.locator('input[type="email"], input#identifierId').first();
    await id.waitFor({ state: 'visible', timeout: 30_000 });
    await id.fill(EMAIL);
    await shot(page, 'identifier-filled');
    if (!await clickAny(page, ['Next', 'Siguiente'])) await id.press('Enter');
    await page.waitForTimeout(4000);
    await shot(page, 'after-identifier');

    console.log('→ password');
    const pw = page.locator('input[type="password"]').first();
    await pw.waitFor({ state: 'visible', timeout: 30_000 });
    await pw.fill(PASS);
    await shot(page, 'password-filled');
    if (!await clickAny(page, ['Next', 'Siguiente'])) await pw.press('Enter');
    await page.waitForTimeout(6000);
    await shot(page, 'after-password');

    // Unverified-app interstitial (the OAuth client is in Testing) and the
    // consent screen. Up to six hops: Advanced → Go to <app> → Continue → the
    // scope page → Select all → Continue/Allow.
    for (let i = 0; i < 6; i += 1) {
      if (page.url().includes('cao.realtimedata.ai')) break;
      const moved =
        await clickAny(page, ['^Advanced$', 'Show advanced'], 3000) ||
        await clickAny(page, ['Go to .*\\(unsafe\\)', 'Go to cao', 'unsafe'], 3000) ||
        await clickAny(page, ['Select all'], 3000) ||
        await clickAny(page, ['^Continue$', '^Allow$', '^Permitir$'], 4000);
      if (!moved) break;
      await shot(page, `consent-${i + 1}`);
    }

    await page.waitForURL(/cao\.realtimedata\.ai/, { timeout: 60_000 }).catch(() => {});
    await page.waitForTimeout(3000);
    await shot(page, 'landed');

    const finalUrl = page.url();
    console.log(`\nfinal url: ${finalUrl}`);
    if (!finalUrl.includes('cao.realtimedata.ai')) {
      throw new Error(`did not return to the app — stuck at ${finalUrl}. Read the screenshots in ${SHOTS}.`);
    }

    // Verify WHICH account signed in. Reporting success without this check is
    // exactly how the wrong inbox got bound in the first place.
    const me = await page.evaluate(async () =>
      fetch('/api/me', { credentials: 'include' }).then(r => r.json()).catch(e => ({ error: String(e) })));
    console.log(`/api/me → ${JSON.stringify(me)}`);
    const signedInAs = String(me?.user?.email || '').toLowerCase();
    if (signedInAs !== EMAIL.toLowerCase()) {
      throw new Error(`WRONG ACCOUNT: signed in as "${signedInAs || 'nobody'}", expected "${EMAIL}". Nothing was bound.`);
    }
    console.log(`\n✅ signed in as ${signedInAs}`);
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch(err => { console.error(`\n❌ ${err?.message || err}`); process.exit(1); });
