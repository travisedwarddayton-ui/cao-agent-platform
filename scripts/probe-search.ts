import { chromium } from 'playwright';
import { r365Login } from '../src/reconciliation/dss-workflow.ts';

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] });
  const ctx = await browser.newContext({
    viewport: { width: 1456, height: 816 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await ctx.newPage();
  page.on('framenavigated', f => console.log('NAV →', f.url()));
  await r365Login(page);
  await page.waitForTimeout(3000);

  // 1. Click Accounting in left sidebar - maybe that exposes a Banking sub-menu
  console.log('\n=== TEST 1: Click Accounting in sidebar ===');
  await page.locator('[aria-label*="Accounting" i], a:has-text("Accounting"), [data-testid*="accounting" i]').first().click({ force: true, timeout: 5000 }).catch(e => console.log('err:', e.message.slice(0,60)));
  await page.waitForTimeout(3000);
  console.log('url:', page.url());
  await page.screenshot({ path: '/tmp/after-accounting.png', fullPage: false });

  // 2. Test deep-link to /react/banking/BankDeposit
  console.log('\n=== TEST 2: deep-link /react/banking/BankDeposit ===');
  await page.goto('https://caobakerycafe.restaurant365.com/react/banking/BankDeposit', { waitUntil: 'commit' }).catch(()=>{});
  await page.waitForTimeout(3000);
  console.log('url:', page.url());

  // 3. Test legacy root hash
  console.log('\n=== TEST 3: deep-link root + hash ===');
  await page.goto('https://caobakerycafe.restaurant365.com/#/form/BankDepositForm/00000000-0000-0000-0000-000000000000', { waitUntil: 'commit' }).catch(()=>{});
  await page.waitForTimeout(3000);
  console.log('url:', page.url());

  // 4. Use search bar
  console.log('\n=== TEST 4: search "Bank Deposit" ===');
  await page.goto('https://caobakerycafe.restaurant365.com/react/home', { waitUntil: 'commit' }).catch(()=>{});
  await page.waitForTimeout(2000);
  await page.locator('input[placeholder*="Search" i]').first().click({ timeout: 5000 }).catch(e => console.log('err:', e.message.slice(0,60)));
  await page.keyboard.type('Bank Deposit', { delay: 50 });
  await page.waitForTimeout(2000);
  await page.screenshot({ path: '/tmp/after-search.png', fullPage: false });
  console.log('url:', page.url());

  await browser.close();
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
