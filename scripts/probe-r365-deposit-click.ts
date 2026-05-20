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
  console.log('clicking + Create at (1303, 27)...');
  await page.mouse.click(1303, 27);
  await page.waitForTimeout(1500);
  console.log('clicking Deposit at (844, 252)...');
  await page.mouse.click(844, 252);
  await page.waitForTimeout(4000);
  console.log('AFTER url:', page.url());
  await page.screenshot({ path: '/tmp/r365-after-deposit.png', fullPage: false });
  console.log('screenshot saved');
  await browser.close();
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
