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
  // Click + Create
  await page.mouse.click(1303, 27);
  await page.waitForTimeout(1500);
  // Click Deposit via testid (proper locator click, fires real events)
  console.log('clicking via locator...');
  await page.locator('[data-testid="create-deposit-button"]').click({ force: true });
  await page.waitForTimeout(4000);
  console.log('URL after locator click:', page.url());
  await page.screenshot({ path: '/tmp/after-deposit-testid.png', fullPage: false });
  await browser.close();
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
