import { chromium } from 'playwright';
import { r365Login } from '../src/reconciliation/dss-workflow.ts';

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] });
  const ctx = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await ctx.newPage();
  await r365Login(page);
  await page.waitForTimeout(4000);
  console.log('home loaded:', page.url());
  // Click the waffle icon (top-left grid)
  await page.mouse.click(365, 28);
  await page.waitForTimeout(2000);
  await page.screenshot({ path: '/tmp/r365-waffle.png', fullPage: false });
  console.log('waffle screenshot saved');
  // Also try clicking the "More" sidebar item
  await page.mouse.click(36, 312);
  await page.waitForTimeout(2000);
  await page.screenshot({ path: '/tmp/r365-more.png', fullPage: false });
  console.log('More screenshot saved');
  await browser.close();
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
