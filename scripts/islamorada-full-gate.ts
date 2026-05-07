// Run the full isApprovable gate against every Islamorada in-progress
// row. Validates ALL four checks per row: Toast coherence (with the
// new tolerance), journal D=C, form healthy (transactionId, validation),
// and R365 grid row present.
//
// This is the production-readiness test — output is the exact list of
// rows the gate would approve vs. refuse, with reason codes.

import 'dotenv/config';
import { chromium } from 'playwright';
import { r365Login } from '../src/reconciliation/dss-workflow.js';
import { isApprovable } from '../src/reconciliation/approval-gates.js';

const DEFAULT_DATES = [
  '2026-04-14', '2026-04-15', '2026-04-16', '2026-04-17', '2026-04-18',
  '2026-04-19', '2026-04-20', '2026-04-21', '2026-04-22', '2026-04-23',
  '2026-04-24', '2026-04-25', '2026-04-26', '2026-04-27', '2026-04-28',
  '2026-04-29', '2026-04-30', '2026-05-01', '2026-05-02', '2026-05-03',
  '2026-05-04', '2026-05-05',
];
const DATES = process.argv[2]
  ? process.argv[2].split(',').map(s => s.trim())
  : DEFAULT_DATES;

(async () => {
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
  });
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await ctx.newPage();

  type Row = { date: string; ok: boolean; reasonCode: string; reason?: string; cohΔ: number | null; tol: number | null; jrnΔ: number | null; ms: number };
  const results: Row[] = [];

  try {
    await r365Login(page);
    console.log('[full-gate] logged in\n');

    for (const date of DATES) {
      const t0 = Date.now();
      try {
        const r = await isApprovable({ page, date, location: 'Islamorada' });
        const ms = Date.now() - t0;
        results.push({
          date,
          ok:         r.ok,
          reasonCode: r.reasonCode,
          reason:     r.reason,
          cohΔ:       r.diagnostics.coherenceVariance,
          jrnΔ:       r.diagnostics.journalVariance,
          ms,
        });
        const verdict = r.ok ? 'APPROVE' : 'REFUSE ';
        console.log(`  ${date}  ${verdict}  ${r.reasonCode.padEnd(20)} (${(ms/1000).toFixed(1)}s)`);
      } catch (e: any) {
        const ms = Date.now() - t0;
        results.push({ date, ok: false, reasonCode: 'gate_error', reason: e?.message ?? String(e), cohΔ: null, tol: null, jrnΔ: null, ms });
        console.log(`  ${date}  ERROR    ${e?.message?.slice(0, 60)} (${(ms/1000).toFixed(1)}s)`);
      }
    }

    console.log('\n' + '='.repeat(110));
    console.log('FULL GATE — Islamorada backlog');
    console.log('='.repeat(110));
    console.log('Date'.padEnd(13) + 'Verdict'.padEnd(10) + 'ReasonCode'.padEnd(22) + 'CohΔ'.padStart(10) + 'Tol'.padStart(8) + 'JrnΔ'.padStart(9) + '  Reason');
    console.log('-'.repeat(110));
    const f = (n: number | null, w = 10) => (n === null ? 'n/a'.padStart(w) : (`$${n.toFixed(2)}`).padStart(w));
    for (const r of results) {
      console.log(
        r.date.padEnd(13) +
        (r.ok ? 'APPROVE' : 'REFUSE').padEnd(10) +
        r.reasonCode.padEnd(22) +
        f(r.cohΔ, 10) +
        f(r.tol, 8) +
        f(r.jrnΔ, 9) +
        `  ${(r.reason ?? '').slice(0, 80)}`,
      );
    }
    console.log('-'.repeat(110));
    const passCount = results.filter(r => r.ok).length;
    const byCode: Record<string, number> = {};
    for (const r of results) if (!r.ok) byCode[r.reasonCode] = (byCode[r.reasonCode] ?? 0) + 1;
    const totalMs = results.reduce((s, r) => s + r.ms, 0);
    console.log(`APPROVE: ${passCount} · REFUSE: ${results.length - passCount}  (${(totalMs/1000).toFixed(0)}s total, avg ${(totalMs/results.length/1000).toFixed(1)}s/row)`);
    if (Object.keys(byCode).length > 0) {
      console.log(`Refusals by reason: ${Object.entries(byCode).map(([k, v]) => `${k}=${v}`).join(' · ')}`);
    }
  } finally {
    await browser.close().catch(() => {});
  }
})().catch(e => { console.error('FATAL:', e?.message ?? e); process.exit(1); });
