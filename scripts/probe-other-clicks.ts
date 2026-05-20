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

  // Test each Create-panel option to see which actually navigate
  const targets = [
    { label: 'Account',     testid: 'create-account-button' },
    { label: 'Budget',      testid: 'create-budget-button' },
    { label: 'JournalEntry',testid: 'create-journal-entry-button' },
    { label: 'Bank',        testid: 'create-bank-button' },
    { label: 'BankAccount', testid: 'create-bank-account-button' },
    { label: 'Deposit',     testid: 'create-deposit-button' },
    { label: 'Reconciliation', testid: 'create-reconciliation-button' },
  ];
  for (const t of targets) {
    await page.goto('https://caobakerycafe.restaurant365.com/react/home', { waitUntil: 'commit' }).catch(()=>{});
    await page.waitForTimeout(2000);
    await page.mouse.click(1303, 27); // open Create panel
    await page.waitForTimeout(1200);
    const exists = await page.evaluate((id) => !!document.querySelector(`[data-testid="${id}"]`), t.testid);
    if (!exists) { console.log(`${t.label}: testid not found`); continue; }
    const before = page.url();
    await page.locator(`[data-testid="${t.testid}"]`).click({ force: true }).catch(e => console.log(`  click err: ${e.message.slice(0,80)}`));
    await page.waitForTimeout(2500);
    const after = page.url();
    console.log(`${t.label.padEnd(15)}: ${before === after ? 'NO NAV (same URL)' : 'NAV → ' + after.slice(0, 100)}`);
  }
  await browser.close();
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
