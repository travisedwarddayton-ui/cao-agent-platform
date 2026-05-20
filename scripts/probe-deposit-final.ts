import { chromium } from 'playwright';
import { r365Login } from '../src/reconciliation/dss-workflow.ts';

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] });
  const ctx = await browser.newContext({
    viewport: { width: 1456, height: 816 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await ctx.newPage();
  // Capture navigation + console
  page.on('framenavigated', f => console.log('NAV:', f.url()));
  page.on('console', m => { if (['error','warning'].includes(m.type())) console.log(`CONSOLE[${m.type()}]:`, m.text().slice(0,140)); });
  page.on('pageerror', e => console.log('PAGEERROR:', e.message));
  await r365Login(page);
  await page.waitForTimeout(3000);
  await page.mouse.click(1303, 27);
  await page.waitForTimeout(1500);

  // Dump the onClick function for the deposit button + check if there's a parent with href
  const introspect = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="create-deposit-button"]') as HTMLElement;
    if (!el) return { error: 'not found' };
    const reactPropsKey = Object.keys(el).find(k => k.startsWith('__reactProps')) as string | undefined;
    const reactProps = reactPropsKey ? (el as any)[reactPropsKey] : null;
    const onClickStr = reactProps?.onClick ? String(reactProps.onClick).slice(0, 400) : null;
    // Walk up to find a clickable ancestor (anchor or button)
    let cur: Element | null = el;
    const clickChain: any[] = [];
    while (cur && clickChain.length < 8) {
      const k = Object.keys(cur).find(x => x.startsWith('__reactProps'));
      const p = k ? (cur as any)[k] : null;
      clickChain.push({ tag: cur.tagName, hasOnClick: !!p?.onClick, role: cur.getAttribute('role'), href: (cur as any).href || null });
      cur = cur.parentElement;
    }
    return { onClickStr, clickChain };
  });
  console.log(JSON.stringify(introspect, null, 2));

  // Try directly invoking the React onClick handler
  console.log('invoking React onClick directly...');
  const invokeResult = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="create-deposit-button"]') as HTMLElement;
    const k = Object.keys(el).find(x => x.startsWith('__reactProps')) as string;
    const handler = (el as any)[k]?.onClick;
    if (!handler) return 'no onClick';
    try {
      const r = el.getBoundingClientRect();
      handler({ preventDefault: () => {}, stopPropagation: () => {}, currentTarget: el, target: el, clientX: r.x + r.width/2, clientY: r.y + r.height/2 });
      return 'invoked';
    } catch (e: any) { return 'invoke error: ' + e.message; }
  });
  console.log('invoke result:', invokeResult);
  await page.waitForTimeout(4000);
  console.log('final url:', page.url());
  await browser.close();
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
