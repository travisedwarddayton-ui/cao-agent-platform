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
  await page.waitForTimeout(4000);
  await page.screenshot({ path: '/tmp/r365-home-1456.png', fullPage: false });
  console.log('saved /tmp/r365-home-1456.png');
  // Try clicking at (1341, 21) — the position Claude said
  console.log('clicking + Create at (1341, 21)...');
  await page.mouse.click(1341, 21);
  await page.waitForTimeout(2000);
  await page.screenshot({ path: '/tmp/r365-create-dropdown.png', fullPage: false });
  console.log('after-click screenshot saved');
  await browser.close();
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
