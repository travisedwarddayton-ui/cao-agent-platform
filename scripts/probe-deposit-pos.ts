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
  await page.screenshot({ path: '/tmp/dropdown-state.png', fullPage: false });
  // Inspect the DOM to find the actual Deposit link bounding box
  const depositBox = await page.evaluate(() => {
    const anchors = Array.from(document.querySelectorAll('a, span, div, li, button'));
    const deposit = anchors.find(el => {
      const text = el.textContent?.trim();
      return text === 'Deposit' && el.getBoundingClientRect().width > 0;
    });
    if (!deposit) return null;
    const r = (deposit as HTMLElement).getBoundingClientRect();
    return { tag: deposit.tagName, x: Math.round(r.x + r.width/2), y: Math.round(r.y + r.height/2), w: Math.round(r.width), h: Math.round(r.height), x0: Math.round(r.x), y0: Math.round(r.y), html: (deposit as HTMLElement).outerHTML.slice(0, 200) };
  });
  console.log('Deposit element bounding box:', JSON.stringify(depositBox, null, 2));
  if (depositBox) {
    console.log('attempting click at center', depositBox.x, depositBox.y);
    await page.mouse.click(depositBox.x, depositBox.y);
    await page.waitForTimeout(4000);
    console.log('after-click URL:', page.url());
    await page.screenshot({ path: '/tmp/after-deposit-by-dom.png', fullPage: false });
  }
  await browser.close();
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
