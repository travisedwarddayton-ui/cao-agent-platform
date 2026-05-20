import { chromium } from 'playwright';
import { r365Login } from '../src/reconciliation/dss-workflow.ts';

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] });
  const ctx = await browser.newContext({
    viewport: { width: 1456, height: 816 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await ctx.newPage();
  await r365Login(page);
  await page.waitForTimeout(3000);
  await page.goto('https://caobakerycafe.restaurant365.com/#/form/BankDepositForm/00000000-0000-0000-0000-000000000000', { waitUntil: 'commit' }).catch(()=>{});
  await page.waitForTimeout(5000);

  // Open Checking Account dropdown via chevron click then type "Hollywood"
  await page.mouse.click(929, 101);
  await page.waitForTimeout(1500);
  await page.keyboard.type('Hollywood', { delay: 50 });
  await page.waitForTimeout(2000);
  // Read all visible dropdown items via DOM
  const items = await page.evaluate(() => {
    const all = Array.from(document.querySelectorAll('li, .k-list-item, [role="option"]'));
    return all.map(el => (el.textContent || '').trim()).filter(t => t && t.length < 200 && /hollywood/i.test(t));
  });
  console.log('Hollywood checking account options:', JSON.stringify(items, null, 2));
  await page.screenshot({ path: '/tmp/hw-acct-dropdown.png', fullPage: false });

  // Also enumerate ALL Hollywood locations in the Location dropdown
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  await page.mouse.click(1406, 101);  // location chevron
  await page.waitForTimeout(2000);
  await page.keyboard.type('Hollywood', { delay: 50 });
  await page.waitForTimeout(1500);
  const locs = await page.evaluate(() => {
    const all = Array.from(document.querySelectorAll('li, .k-list-item, [role="option"]'));
    return all.map(el => (el.textContent || '').trim()).filter(t => t && t.length < 200 && /hollywood/i.test(t));
  });
  console.log('Hollywood location options:', JSON.stringify(locs, null, 2));
  await browser.close();
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
