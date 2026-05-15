#!/usr/bin/env tsx
// Probe UEM's actual login flow. Drives Playwright to merchants.ubereats.com,
// fills the email, clicks Continue, then SCREENSHOTS what shows up next so
// we can see what the state machine needs to detect.
//
// Saves screenshots to /tmp/uem-probe-*.png. Prints the URL and a list of
// visible inputs at each step.

import { chromium } from 'playwright';

async function main() {
  const email    = process.env.UEM_EMAIL;
  const password = process.env.UEM_PASSWORD;
  if (!email) {
    console.error('Set UEM_EMAIL (and optionally UEM_PASSWORD) in env.');
    process.exit(1);
  }

  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled'],
  });
  const context = await browser.newContext({
    viewport:  { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();

  const snap = async (label: string) => {
    const url = page.url();
    const inputs = await page.locator('input').evaluateAll((els) => {
      return els.map(el => ({
        name:  el.getAttribute('name') || '',
        type:  el.getAttribute('type') || '',
        id:    el.getAttribute('id')   || '',
        placeholder: el.getAttribute('placeholder') || '',
        ariaLabel:   el.getAttribute('aria-label')  || '',
        autocomplete: el.getAttribute('autocomplete') || '',
        visible: (el as HTMLElement).offsetParent !== null,
      }));
    });
    const buttons = await page.locator('button').evaluateAll((els) => {
      return els.map(el => ({
        text: (el.textContent || '').trim().slice(0, 50),
        type: el.getAttribute('type') || '',
        ariaLabel: el.getAttribute('aria-label') || '',
      })).filter(b => b.text || b.ariaLabel);
    });
    const path = `/tmp/uem-probe-${label}.png`;
    await page.screenshot({ path, fullPage: true });
    console.log(`\n=== ${label} ===`);
    console.log(`URL: ${url}`);
    console.log(`Inputs:`, JSON.stringify(inputs.filter(i => i.visible), null, 2));
    console.log(`Buttons:`, JSON.stringify(buttons, null, 2));
    console.log(`Screenshot: ${path}`);
  };

  try {
    console.log('Navigating to UEM…');
    await page.goto('https://merchants.ubereats.com/manager/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForTimeout(2000);
    await snap('01-landing');

    // Try to find an email input.
    const emailLocator = page.locator('input[type="email"], input[name="EMAIL_ADDRESS"], input[name="userIdentifier"], input[autocomplete="username"]').first();
    if (await emailLocator.count() === 0) {
      console.log('No email input found on landing page — UEM probably needs a different entry URL.');
      await snap('02-no-email-input');
      return;
    }
    await emailLocator.fill(email);
    console.log(`Filled email field.`);

    // Click Continue / Next.
    const submitLocator = page.locator('button[type="submit"], button:has-text("Continue"), button:has-text("Next")').first();
    await submitLocator.click().catch(() => page.keyboard.press('Enter'));

    // Wait for navigation or content change.
    await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
    await page.waitForTimeout(3000);
    await snap('03-after-email');

    if (password) {
      const passLocator = page.locator('input[type="password"], input[name="PASSWORD"]').first();
      const count = await passLocator.count();
      if (count > 0) {
        await passLocator.fill(password);
        console.log('Filled password field.');
        const subPwd = page.locator('button[type="submit"], button:has-text("Continue"), button:has-text("Sign in"), button:has-text("Log in")').first();
        await subPwd.click().catch(() => page.keyboard.press('Enter'));
        await page.waitForTimeout(4000);
        await snap('04-after-password');
      } else {
        console.log(`No password field after email step — UEM may have sent a magic link or 2FA challenge first.`);
      }
    }
  } catch (err: any) {
    console.error('Probe failed:', err?.message ?? err);
    await snap('99-error');
  } finally {
    await browser.close();
  }
}

main().then(() => process.exit(0));
