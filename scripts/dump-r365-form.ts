// Dump the FULL R365 DSS form body for one (date, location) pair.
// Read-only — no R365 mutation. Used to identify which fields R365 records
// beyond NetSales (gift cards, comps, service charges, deferred revenue, etc.)
//
// Usage: tsx scripts/dump-r365-form.ts <date> <location>

import 'dotenv/config';
import { chromium } from 'playwright';
import { r365Login, getDSSFormUrls } from '../src/reconciliation/dss-workflow.js';

async function main(): Promise<void> {
  const date     = process.argv[2];
  const location = process.argv[3];
  if (!date || !location) {
    console.error('usage: tsx scripts/dump-r365-form.ts <date> <location>');
    process.exit(2);
  }

  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
  });
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await ctx.newPage();

  try {
    await r365Login(page);
    console.log(`[dump-form] logged in; fetching form for ${location} on ${date}\n`);

    const formUrls = await getDSSFormUrls(page, date);
    const formUrl  = formUrls.get(location);
    if (!formUrl) {
      console.error(`No form URL found for ${location} on ${date}`);
      process.exit(1);
    }

    await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
    await page.waitForTimeout(2_500);
    const frame = page.frames().find(f => /DailySalesSummary/i.test(f.url()));
    if (!frame) { console.error('iframe did not load'); process.exit(1); }

    const formId = formUrl.split('/').pop()!;
    const body = await frame.evaluate(async (id) => {
      const r = await fetch(`/ServiceStack/DailySalesSummaries/${id}`, {
        credentials: 'include',
        headers:     { Accept: 'application/json' },
      });
      if (!r.ok) return { __error: `HTTP ${r.status}` };
      return await r.json();
    }, formId);

    if ((body as any).__error) { console.error(`form GET failed: ${(body as any).__error}`); process.exit(1); }

    const b = body as any;

    console.log('=== TOP-LEVEL FIELDS ===');
    for (const [k, v] of Object.entries(b)) {
      if (k === 'model' || k === 'validation') continue;
      const preview = typeof v === 'object' ? JSON.stringify(v).slice(0, 120) : String(v);
      console.log(`  ${k}: ${preview}`);
    }

    console.log('\n=== validation ===');
    console.log(JSON.stringify(b.validation, null, 2));

    console.log('\n=== model — ALL non-null/non-zero numeric fields ===');
    const model = b.model ?? {};
    const numericFields = Object.entries(model)
      .filter(([_, v]) => typeof v === 'number' && (v as number) !== 0)
      .sort(([a], [b]) => a.localeCompare(b));
    for (const [k, v] of numericFields) {
      console.log(`  ${k.padEnd(40)} = $${(v as number).toFixed(2)}`);
    }

    console.log('\n=== model — string fields (status, names, etc.) ===');
    const stringFields = Object.entries(model)
      .filter(([_, v]) => typeof v === 'string' && v !== '' && v !== null)
      .sort(([a], [b]) => a.localeCompare(b));
    for (const [k, v] of stringFields) {
      const trimmed = String(v).slice(0, 80);
      console.log(`  ${k.padEnd(40)} = ${trimmed}`);
    }

    console.log('\n=== model — boolean / null fields ===');
    const otherFields = Object.entries(model)
      .filter(([_, v]) => typeof v === 'boolean' || v === null)
      .sort(([a], [b]) => a.localeCompare(b));
    for (const [k, v] of otherFields) {
      console.log(`  ${k.padEnd(40)} = ${v}`);
    }

    console.log('\n=== model — array/object sub-structures ===');
    const complexFields = Object.entries(model)
      .filter(([_, v]) => v !== null && typeof v === 'object');
    for (const [k, v] of complexFields) {
      const arr = Array.isArray(v);
      console.log(`  ${k}  [${arr ? `array len=${(v as any[]).length}` : 'object'}]`);
      if (arr && (v as any[]).length > 0) {
        console.log(`    first item keys: ${Object.keys((v as any[])[0] || {}).join(', ')}`);
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch(e => { console.error('FATAL:', e.message ?? e); process.exit(1); });
