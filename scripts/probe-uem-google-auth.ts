#!/usr/bin/env tsx
// Probe whether clicking "Continue with Google" on auth.uber.com bypasses
// the puzzle. If Uber trusts Google as an IdP and skips its puzzle for OAuth
// logins, this is a possible server-side path.
//
// Saves screenshots at each step to /tmp/uem-google-*.png.

import { chromium } from 'playwright';

async function main() {
  const email    = process.env.GOOGLE_EMAIL;
  const password = process.env.GOOGLE_PASSWORD;
  if (!email || !password) {
    console.error('Set GOOGLE_EMAIL and GOOGLE_PASSWORD.');
    process.exit(1);
  }

  const browser = await chromium.launch({
    headless: true,
    args: ['--disable-blink-features=AutomationControlled'],
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });
  const page = await context.newPage();

  const snap = async (label: string) => {
    const url = page.url();
    const path = `/tmp/uem-google-${label}.png`;
    await page.screenshot({ path, fullPage: false });
    console.log(`[${label}] ${url}`);
    console.log(`  → ${path}`);
  };

  try {
    console.log('Step 1: navigate to UEM (will redirect to auth)…');
    await page.goto('https://merchants.ubereats.com/manager/', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2000);
    await snap('01-landing');

    console.log('Step 2: click "Continue with Google"…');
    const googleBtn = page.locator('button:has-text("Continue with Google")').first();
    const count = await googleBtn.count();
    if (count === 0) {
      console.log('  ❌ No "Continue with Google" button found.');
      await snap('02-no-google-button');
      return;
    }
    // The button opens a Google sign-in page — either in a popup or by
    // navigating the current tab. We listen for both.
    const popupPromise = page.waitForEvent('popup', { timeout: 5_000 }).catch(() => null);
    await googleBtn.click();
    const popup = await popupPromise;
    const googlePage = popup ?? page;
    if (popup) {
      console.log('  ✓ Opened in a popup.');
    } else {
      console.log('  ✓ Navigated current tab.');
    }
    await googlePage.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
    await googlePage.waitForTimeout(2500);
    console.log(`  url=${googlePage.url()}`);
    await googlePage.screenshot({ path: '/tmp/uem-google-03-after-click.png' });

    // Did Uber's puzzle show up?
    const captchaCount = await page.locator('text=Protecting your account').count();
    if (captchaCount > 0) {
      console.log('  ❌ Uber puzzle still showed up on parent tab.');
      await snap('04-uber-puzzle');
      return;
    }

    console.log('Step 3: sign into Google…');
    const googleEmailField = googlePage.locator('input[type="email"]').first();
    if ((await googleEmailField.count()) === 0) {
      console.log('  Google did not show an email field — maybe already signed in or different layout.');
      await googlePage.screenshot({ path: '/tmp/uem-google-05-no-google-email.png' });
      // Wait to see if it auto-redirects.
      for (let i = 0; i < 10; i++) {
        await googlePage.waitForTimeout(1500);
        const url = googlePage.url();
        console.log(`  t=${(i+1)*1.5}s url=${url.slice(0, 100)}`);
        if (/merchants\.ubereats\.com/.test(url) || /restaurant\.uber\.com/.test(url)) {
          console.log('  ✅ Redirected to UEM dashboard!');
          break;
        }
      }
      return;
    }
    await googleEmailField.fill(email);
    await googlePage.locator('button:has-text("Next"), #identifierNext').first().click();
    await googlePage.waitForTimeout(3000);
    await googlePage.screenshot({ path: '/tmp/uem-google-06-after-email.png' });

    // Google may show a CAPTCHA / phone-verify / password screen.
    const pwd = googlePage.locator('input[type="password"]').first();
    if ((await pwd.count()) === 0) {
      console.log('  Google did not show a password field after email — likely CAPTCHA or interrupted.');
      const url = googlePage.url();
      console.log(`  url=${url}`);
      await googlePage.screenshot({ path: '/tmp/uem-google-07-no-password.png' });
      return;
    }
    await pwd.fill(password);
    await googlePage.locator('button:has-text("Next"), #passwordNext').first().click();
    await googlePage.waitForTimeout(5000);
    await googlePage.screenshot({ path: '/tmp/uem-google-08-after-google-password.png' });

    // Watch for the redirect back to UEM.
    for (let i = 0; i < 20; i++) {
      await googlePage.waitForTimeout(1500);
      const url = googlePage.url();
      console.log(`  t=${(i+1)*1.5}s url=${url.slice(0, 100)}`);
      if (/merchants\.ubereats\.com/.test(url) || /restaurant\.uber\.com/.test(url)) {
        console.log('  ✅ Landed on UEM!');
        await googlePage.screenshot({ path: '/tmp/uem-google-09-final.png' });

        // Extract cookies — this is what we'd capture in production.
        const cookies = await context.cookies();
        const uberCookies = cookies.filter(c => /\.uber\.com|ubereats\.com/.test(c.domain));
        console.log(`  Captured ${uberCookies.length} Uber-domain cookies.`);
        console.log(`  Domains: ${[...new Set(uberCookies.map(c => c.domain))].join(', ')}`);
        return;
      }
    }
    console.log('  ❌ Did not reach UEM within 30s after Google sign-in.');
  } catch (err: any) {
    console.error('Probe failed:', err?.message ?? err);
  } finally {
    await browser.close();
  }
}

main().then(() => process.exit(0));
