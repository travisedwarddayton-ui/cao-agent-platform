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
  await page.waitForTimeout(6000);
  // Step 1: change Location dropdown to "01 - Hollywood"
  console.log('Setting Location dropdown to 01 - Hollywood...');
  // Find the Location dropdown via DOM
  const locInfo = await page.evaluate(() => {
    const all = Array.from(document.querySelectorAll('input, select, .k-dropdown, .k-combobox'));
    return all.map(el => {
      const e = el as HTMLElement;
      return { tag: el.tagName, id: e.id, role: e.getAttribute('role'), name: e.getAttribute('name'), aria: e.getAttribute('aria-label'), placeholder: (e as any).placeholder, value: (e as any).value, testid: e.getAttribute('data-testid') };
    }).filter(x => x.name?.includes('location') || x.id?.toLowerCase().includes('location') || x.aria?.toLowerCase().includes('location') || x.testid?.toLowerCase().includes('location'));
  });
  console.log('Location elements:', JSON.stringify(locInfo, null, 2));
  // Try clicking the Location dropdown arrow + typing
  await page.locator('input[aria-controls*="Location" i], input[name*="Location" i]').first().click({ force: true, timeout: 5000 }).catch(e => console.log('loc click err:', e.message.slice(0,80)));
  await page.keyboard.type('Hollywood', { delay: 50 });
  await page.waitForTimeout(1500);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(3000);
  await page.screenshot({ path: '/tmp/r365-loc-changed.png', fullPage: false });
  // Inspect Checking Account dropdown options - click it open
  console.log('Opening Checking Account dropdown...');
  await page.locator('input[aria-controls*="Checking" i], input[name*="Checking" i]').first().click({ force: true, timeout: 5000 }).catch(e => console.log('chk click err:', e.message.slice(0,80)));
  await page.waitForTimeout(2000);
  await page.screenshot({ path: '/tmp/r365-checking-options.png', fullPage: false });
  console.log('saved /tmp/r365-checking-options.png');
  // Try typing 'Hollywood' to filter
  await page.keyboard.type('Hollywood', { delay: 50 });
  await page.waitForTimeout(2000);
  await page.screenshot({ path: '/tmp/r365-checking-filter.png', fullPage: false });
  await browser.close();
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
