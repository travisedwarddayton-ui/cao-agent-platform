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

  // Inspect deeper: find all ancestors with click handlers, and look at href if any
  const info = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="create-deposit-button"]');
    if (!el) return { error: 'not found' };
    const ancestors: any[] = [];
    let cur: Element | null = el;
    let depth = 0;
    while (cur && depth < 6) {
      ancestors.push({
        tag: cur.tagName,
        attrs: Array.from(cur.attributes).map(a => `${a.name}=${a.value.slice(0, 60)}`).join(' '),
        textShort: (cur.textContent || '').trim().slice(0, 40),
      });
      cur = cur.parentElement;
      depth++;
    }
    // Try the React props way: find onClick handler
    const reactPropsKey = Object.keys(el).find(k => k.startsWith('__reactProps') || k.startsWith('__reactEventHandlers'));
    const reactProps = reactPropsKey ? (el as any)[reactPropsKey] : null;
    return {
      ancestors,
      hasReactOnClick: !!(reactProps?.onClick),
      reactPropsKey,
    };
  });
  console.log(JSON.stringify(info, null, 2));

  // Try dispatching native click directly on the element
  console.log('trying element.click() via evaluate...');
  await page.evaluate(() => {
    const el = document.querySelector('[data-testid="create-deposit-button"]') as HTMLElement;
    if (el) el.click();
  });
  await page.waitForTimeout(4000);
  console.log('URL after element.click():', page.url());
  await browser.close();
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
