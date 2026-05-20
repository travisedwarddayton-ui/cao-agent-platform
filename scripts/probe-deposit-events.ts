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
  await page.mouse.click(1303, 27);
  await page.waitForTimeout(1500);
  // Try locator.click() WITHOUT force=true (Playwright auto-scrolls and uses CDP-level dispatch)
  console.log('attempt 1: locator.click() (no force)...');
  try { await page.locator('[data-testid="create-deposit-button"]').click({ timeout: 5000 }); } catch (e: any) { console.log('  failed:', e.message.slice(0,80)); }
  await page.waitForTimeout(3000);
  console.log('  url:', page.url());
  if (page.url().includes('BankDepositForm')) { console.log('SUCCESS via locator.click()'); await browser.close(); return; }

  // Re-open dropdown
  await page.mouse.click(1303, 27);
  await page.waitForTimeout(1500);

  // Attempt 2: mouse.move then mouse.down + mouse.up at the element center
  console.log('attempt 2: explicit move + down + up at (866, 253)...');
  await page.mouse.move(866, 253);
  await page.waitForTimeout(100);
  await page.mouse.down();
  await page.waitForTimeout(50);
  await page.mouse.up();
  await page.waitForTimeout(3000);
  console.log('  url:', page.url());
  if (page.url().includes('BankDepositForm')) { console.log('SUCCESS via move+down+up'); await browser.close(); return; }

  // Re-open
  await page.mouse.click(1303, 27);
  await page.waitForTimeout(1500);

  // Attempt 3: pointerdown+pointerup events on element (React typically listens to onPointerDown for buttons)
  console.log('attempt 3: dispatch pointer + mouse events...');
  await page.evaluate(() => {
    const el = document.querySelector('[data-testid="create-deposit-button"]') as HTMLElement;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const cx = r.x + r.width/2, cy = r.y + r.height/2;
    for (const type of ['pointerdown','mousedown','pointerup','mouseup','click']) {
      el.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0 }));
    }
  });
  await page.waitForTimeout(3000);
  console.log('  url:', page.url());
  await browser.close();
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
