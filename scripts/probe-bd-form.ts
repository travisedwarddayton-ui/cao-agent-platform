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
  const URL = 'https://caobakerycafe.restaurant365.com/#/form/BankDepositForm/00000000-0000-0000-0000-000000000000';
  console.log('goto:', URL);
  await page.goto(URL, { waitUntil: 'commit' }).catch(()=>{});
  await page.waitForTimeout(7000);
  console.log('after 7s url:', page.url());
  await page.screenshot({ path: '/tmp/bd-form-rendered.png', fullPage: false });
  await browser.close();
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
