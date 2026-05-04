// Batch dry-run smoke test.
//
// Logs in to R365 ONCE, scrapes the DSS grid across a date window to find
// Unapproved candidates, then runs the vision agent in dryRun=true against
// up to N of them — all in the same browser session.
//
// Goal: empirical validation of first-click targeting accuracy across many
// real R365 screens before risking a live commit.
//
// Usage:
//   MONGO_URI=... tsx scripts/dry-run-batch.ts [count] [date1,date2,...]
//
// Defaults: count=10, dates=last 5 days.

import 'dotenv/config';
import { chromium } from 'playwright';
import {
  r365Login,
  getDSSFormUrls,
  fetchDSSStatusMap,
} from '../src/reconciliation/dss-workflow.js';
import { runVisionApprove } from '../src/reconciliation/vision-approve-agent.js';
import { dismissBlockingModals } from '../src/reconciliation/approve-via-vision.js';
import { makeScreenshotSink } from '../src/reconciliation/screenshot-sink.js';

interface Candidate {
  date:     string;
  location: string;
  formUrl:  string;
}

interface CaseResult {
  date:           string;
  location:       string;
  status:         string;
  stepCount:      number;
  firstClickX:    number | null;
  firstClickY:    number | null;
  firstReasoning: string;
  totalTokens:    number;
  durationMs:     number;
  agentReason?:   string;
}

// Approximate bounding box of R365's "Approve ▾" toolbar dropdown,
// derived from the manual screenshot review of step1.png. Used only
// for an automated correctness check; the agent's reasoning text is the
// real signal.
const APPROVE_BOX = { xMin: 100, xMax: 200, yMin: 10, yMax: 35 };

function lastNDates(n: number): string[] {
  const out: string[] = [];
  for (let i = 1; i <= n; i++) {
    const d = new Date(Date.now() - i * 86_400_000);
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

async function main(): Promise<void> {
  const targetCount = Number(process.argv[2] || 10);
  const dates = process.argv[3] ? process.argv[3].split(',') : lastNDates(5);

  console.log(`[batch] target count: ${targetCount}`);
  console.log(`[batch] scanning dates: ${dates.join(', ')}`);

  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
    ],
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();
  const sink = makeScreenshotSink();

  try {
    await r365Login(page);
    console.log('[batch] logged in');

    // Scrape candidates across all dates — filter to ApprovalStatus="Unapproved"
    // because already-Approved rows just exercise the done(already_approved)
    // short-circuit, not the targeting logic we want to stress-test.
    const candidates: Candidate[] = [];
    for (const date of dates) {
      const formUrls    = await getDSSFormUrls(page, date);
      const statusMap   = await fetchDSSStatusMap(page, date);
      let added = 0;
      let skippedApproved = 0;
      for (const [location, formUrl] of formUrls) {
        const status = statusMap.get(location)?.approvalStatus?.toLowerCase() ?? 'unknown';
        if (status === 'approved') { skippedApproved++; continue; }
        candidates.push({ date, location, formUrl });
        added++;
      }
      console.log(`[batch] ${date}: +${added} unapproved (${skippedApproved} skipped already-approved; total ${candidates.length})`);
      if (candidates.length >= targetCount * 2) break;
    }

    if (candidates.length === 0) {
      console.error('[batch] no candidates found across the scanned dates');
      process.exit(1);
    }

    // Diversify: prefer location variety. Keep ordering stable but shuffle
    // for diversity if there are duplicates. Cap at targetCount.
    const seenLocations = new Set<string>();
    const diverseFirst: Candidate[] = [];
    const fallbacks:   Candidate[] = [];
    for (const c of candidates) {
      if (seenLocations.has(c.location)) {
        fallbacks.push(c);
      } else {
        diverseFirst.push(c);
        seenLocations.add(c.location);
      }
    }
    const selected = [...diverseFirst, ...fallbacks].slice(0, targetCount);

    console.log(`\n[batch] selected ${selected.length} cases:`);
    for (const c of selected) console.log(`   ${c.date}  ${c.location}`);
    console.log();

    const results: CaseResult[] = [];

    for (let i = 0; i < selected.length; i++) {
      const c = selected[i];
      console.log(`\n=== [${i + 1}/${selected.length}] ${c.date} ${c.location} ===`);
      try {
        await page.goto(c.formUrl, { waitUntil: 'commit', timeout: 60_000 });
        await page.waitForTimeout(2_500);
        const frame = page.frames().find(f => /DailySalesSummary/i.test(f.url()));
        if (!frame) throw new Error('iframe did not load');

        const dismissed = await dismissBlockingModals(page);
        if (dismissed.length > 0) console.log(`   dismissed: ${dismissed.join(', ')}`);
        await page.waitForTimeout(800);

        const run = await runVisionApprove({
          page,
          context: { date: c.date, location: c.location },
          sink,
          dryRun:  true,
        });

        const firstClick = run.steps.find(s => s.tool === 'click');
        const x = firstClick && Number.isFinite(Number((firstClick.params as any).x)) ? Number((firstClick.params as any).x) : null;
        const y = firstClick && Number.isFinite(Number((firstClick.params as any).y)) ? Number((firstClick.params as any).y) : null;
        const inBox = x !== null && y !== null
          && x >= APPROVE_BOX.xMin && x <= APPROVE_BOX.xMax
          && y >= APPROVE_BOX.yMin && y <= APPROVE_BOX.yMax;

        results.push({
          date:           c.date,
          location:       c.location,
          status:         run.status,
          stepCount:      run.steps.length,
          firstClickX:    x,
          firstClickY:    y,
          firstReasoning: (firstClick?.reasoning ?? '').slice(0, 220),
          totalTokens:    run.inputTokens + run.outputTokens,
          durationMs:     run.durationMs,
          agentReason:    run.reason,
        });
        console.log(`   first-click: (${x}, ${y}) ${inBox ? '✓ approve-box' : '✗ outside'}`);
        console.log(`   status: ${run.status}  steps: ${run.steps.length}  tokens: ${run.inputTokens}+${run.outputTokens}  ${run.durationMs}ms`);
      } catch (err: any) {
        console.error(`   ERROR: ${err.message}`);
        results.push({
          date:           c.date,
          location:       c.location,
          status:         'error',
          stepCount:      0,
          firstClickX:    null,
          firstClickY:    null,
          firstReasoning: '',
          totalTokens:    0,
          durationMs:     0,
          agentReason:    err.message,
        });
      }
    }

    console.log('\n\n========================================================================');
    console.log('SUMMARY (n=' + results.length + ')');
    console.log('========================================================================');
    let inBoxCount = 0;
    let totalTokens = 0;
    for (const r of results) {
      const inBox = r.firstClickX !== null && r.firstClickY !== null
        && r.firstClickX >= APPROVE_BOX.xMin && r.firstClickX <= APPROVE_BOX.xMax
        && r.firstClickY >= APPROVE_BOX.yMin && r.firstClickY <= APPROVE_BOX.yMax;
      if (inBox) inBoxCount++;
      totalTokens += r.totalTokens;
      console.log(
        `${r.date}  ${r.location.padEnd(20)}  ` +
        `click=(${String(r.firstClickX).padStart(4)},${String(r.firstClickY).padStart(3)})  ` +
        `${inBox ? '✓' : '✗'}  ` +
        `steps=${r.stepCount}  tok=${r.totalTokens}  ` +
        `${r.durationMs}ms`,
      );
      if (r.firstReasoning) {
        console.log(`     ↳ ${r.firstReasoning}`);
      }
    }
    console.log('------------------------------------------------------------------------');
    console.log(`First-click hit-rate on Approve box: ${inBoxCount}/${results.length} (${Math.round(100*inBoxCount/results.length)}%)`);
    console.log(`Total tokens used: ${totalTokens.toLocaleString()}`);
    const totalCostUSD = (totalTokens / 1_000_000) * 6; // rough Sonnet 4.6 blended rate
    console.log(`Approx cost: $${totalCostUSD.toFixed(2)}`);

    process.exit(0);
  } catch (err: any) {
    console.error('[batch] FATAL:', err.message ?? err);
    console.error(err.stack);
    process.exit(1);
  } finally {
    await browser.close().catch(() => {});
  }
}

main();
