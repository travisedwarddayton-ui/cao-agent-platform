// Run the accounting gate AND the vision agent (dry-run, no clicks) on
// each date. Side-by-side comparison.
//
// Dry-run vision agreement ≠ status=='approved' — that's impossible in
// dry-run by design (the click can't actually open the dropdown). The
// real signal is whether the agent's FIRST click landed inside the
// Approve-button box. If so, the production commit (dryRun=false) would
// open the dropdown and complete the action.
//
// Usage: tsx scripts/islamorada-vision-vs-gate.ts [date1,date2,...] [location]
// Default: the 3 most recent Islamorada APPROVE days from the full-gate run.

import 'dotenv/config';
import { chromium } from 'playwright';
import { r365Login, getDSSFormUrls } from '../src/reconciliation/dss-workflow.js';
import { isApprovable } from '../src/reconciliation/approval-gates.js';
import { runVisionApprove } from '../src/reconciliation/vision-approve-agent.js';
import { dismissBlockingModals } from '../src/reconciliation/approve-via-vision.js';
import { makeScreenshotSink } from '../src/reconciliation/screenshot-sink.js';

const dateArg  = process.argv[2] || '2026-04-17,2026-04-28,2026-05-04';
const location = process.argv[3] || 'Islamorada';
const DATES    = dateArg.split(',').map(s => s.trim()).filter(Boolean);

const APPROVE_BOX = { xMin: 100, xMax: 200, yMin: 10, yMax: 35 };
function inApproveBox(x: number | null, y: number | null): boolean {
  return x !== null && y !== null
    && x >= APPROVE_BOX.xMin && x <= APPROVE_BOX.xMax
    && y >= APPROVE_BOX.yMin && y <= APPROVE_BOX.yMax;
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
  });
  const ctx = await browser.newContext({
    viewport:  { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await ctx.newPage();
  const sink = makeScreenshotSink();

  type RowReport = {
    date:        string;
    gateOk:      boolean;
    gateReason:  string;
    cohΔ:        number | null;
    tol:         number | null;
    jrnΔ:        number | null;
    visionStatus: string;
    firstX:      number | null;
    firstY:      number | null;
    inBox:       boolean;
    steps:       number;
    tokens:      number;
    costUsd:     number;
    gateMs:      number;
    visionMs:    number;
    productionReady: boolean;
  };
  const reports: RowReport[] = [];

  try {
    await r365Login(page);
    console.log(`[vs] logged in · target ${location} dates=[${DATES.join(', ')}]\n`);

    for (const date of DATES) {
      console.log('═'.repeat(78));
      console.log(`ROW: ${location} ${date}`);
      console.log('═'.repeat(78));

      // 1) gate
      const t0 = Date.now();
      const gate = await isApprovable({ page, date, location });
      const gateMs = Date.now() - t0;
      const d = gate.diagnostics;

      console.log(`  GATE:    ${gate.ok ? 'APPROVE' : 'REFUSE'}  (${gate.reasonCode}, ${(gateMs/1000).toFixed(1)}s)`);
      console.log(`           Toast=$${d.toastNetSales?.toFixed(2) ?? 'n/a'}  R365=$${d.r365NetSales?.toFixed(2) ?? 'n/a'}  CohΔ=$${d.coherenceVariance?.toFixed(2) ?? 'n/a'} (strict $0)  JrnΔ=$${d.journalVariance?.toFixed(2) ?? 'n/a'}  txnId=${d.r365TransactionId ? 'ok' : 'null'}`);

      // 2) vision (only if gate passes — no point clicking on a refused row)
      let firstX: number | null = null, firstY: number | null = null;
      let visionStatus = 'skipped', steps = 0, tokens = 0, visionMs = 0;
      if (gate.ok) {
        const formUrls = await getDSSFormUrls(page, date);
        const formUrl  = formUrls.get(location);
        if (!formUrl) {
          console.log('  VISION:  skipped (no form URL)');
        } else {
          await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
          await page.waitForTimeout(2_500);
          const dismissed = await dismissBlockingModals(page);
          if (dismissed.length > 0) console.log(`           dismissed modals: ${dismissed.join(', ')}`);
          await page.waitForTimeout(800);

          const vt0 = Date.now();
          const run = await runVisionApprove({ page, context: { date, location }, sink, dryRun: true });
          visionMs = Date.now() - vt0;

          const firstClick = run.steps.find(s => s.tool === 'click');
          firstX = firstClick && Number.isFinite(Number((firstClick.params as any).x)) ? Number((firstClick.params as any).x) : null;
          firstY = firstClick && Number.isFinite(Number((firstClick.params as any).y)) ? Number((firstClick.params as any).y) : null;
          visionStatus = run.status;
          steps  = run.steps.length;
          tokens = run.inputTokens + run.outputTokens;

          const inBox = inApproveBox(firstX, firstY);
          console.log(`  VISION:  first-click=(${firstX},${firstY}) ${inBox ? '✓ inside Approve box' : '✗ OUTSIDE expected region'}  steps=${steps}  tokens=${tokens}  ${(visionMs/1000).toFixed(1)}s`);
          if (firstClick?.reasoning) console.log(`           ↳ "${firstClick.reasoning.slice(0, 160)}"`);
        }
      } else {
        console.log('  VISION:  skipped (gate refused)');
      }

      const inBox = inApproveBox(firstX, firstY);
      const productionReady = gate.ok && inBox;
      console.log(`  VERDICT: ${productionReady ? '✓ PRODUCTION-READY (gate approves AND vision finds button)' : (gate.ok ? '⚠ gate approves but vision missed Approve box' : '✗ gate refuses — would not commit')}`);

      reports.push({
        date,
        gateOk:        gate.ok,
        gateReason:    gate.reasonCode,
        cohΔ:          d.coherenceVariance,
        jrnΔ:          d.journalVariance,
        visionStatus,
        firstX, firstY,
        inBox,
        steps, tokens,
        costUsd:       (tokens / 1_000_000) * 6,
        gateMs, visionMs,
        productionReady,
      });
      console.log();
    }

    // ── Summary ─────────────────────────────────────────────────────────
    console.log('═'.repeat(78));
    console.log(`SUMMARY · ${location} · ${reports.length} rows`);
    console.log('═'.repeat(78));
    console.log('Date'.padEnd(13) + 'Gate'.padEnd(10) + 'Vision click'.padEnd(18) + 'In box'.padEnd(8) + 'Tokens'.padStart(8) + '  Verdict');
    console.log('-'.repeat(78));
    for (const r of reports) {
      const click = r.firstX !== null ? `(${r.firstX},${r.firstY})` : '—';
      console.log(
        r.date.padEnd(13) +
        (r.gateOk ? 'APPROVE' : 'REFUSE').padEnd(10) +
        click.padEnd(18) +
        (r.gateOk ? (r.inBox ? '✓' : '✗').padEnd(8) : '—'.padEnd(8)) +
        String(r.tokens).padStart(8) +
        `  ${r.productionReady ? '✓ READY' : (r.gateOk ? '⚠ vision miss' : '✗ refused')}`,
      );
    }
    const ready = reports.filter(r => r.productionReady).length;
    const totalCost = reports.reduce((s, r) => s + r.costUsd, 0);
    console.log('-'.repeat(78));
    console.log(`Production-ready: ${ready}/${reports.length}  ·  Total cost: $${totalCost.toFixed(2)}`);
  } finally {
    await browser.close().catch(() => {});
  }
})().catch(e => { console.error('FATAL:', e?.message ?? e); process.exit(1); });
