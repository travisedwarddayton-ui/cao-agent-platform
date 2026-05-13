// One-shot remediation for the 4 Islamorada phantom-shortage rows
// identified by the dss-audit-graph on 2026-05-13.
//
// Process per row:
//   1. BEFORE snapshot: read current grid state via fetchDSSStatusMap.
//   2. probeUnapprove(date, location): walks status back from Approved.
//   3. runDSSCommitGraph: vision-types the deposit, vision-clicks Approve,
//      verifies post-state (strict-zero), auto-unapproves on any violation.
//   4. AFTER snapshot: read final grid state.
//   5. Compare BEFORE vs AFTER. Pin outcome to one of {clean, walked_back,
//      vision_failed, gate_refused}.
//
// No new Playwright primitives — uses the same code path that the
// /api/reconciliation/workflow/approve endpoint already exercises in
// production. Idempotent: re-running over already-fixed rows is a no-op
// because runDSSCommitGraph's gate refuses Approved rows with reasonCode='pass'.
//
// Travis 2026-05-13: this is the executable form of the audit's remediation
// manifest. Run from repo root with the MONGO_URI env var set:
//
//   MONGO_URI=$(gcloud secrets versions access latest --secret=cao-mongo-uri \
//     --project=spring-iris-316216) \
//   npx tsx scripts/remediate-islamorada-phantoms.ts

import 'dotenv/config';
import { chromium } from 'playwright';
import {
  fetchDSSStatusMap,
  getDSSFormUrls,
  r365Login,
  probeUnapprove,
} from '../src/reconciliation/dss-workflow.js';
import { runDSSCommitGraph } from '../src/reconciliation/dss-commit-graph.js';
import { makeScreenshotSink } from '../src/reconciliation/screenshot-sink.js';
import { closeMongo } from '../src/db/mongo.js';

const ROWS = [
  '2026-04-28',
  '2026-04-30',
  '2026-05-02',
  '2026-05-04',
];
const LOCATION = 'Islamorada';

interface GridState {
  status:       string;
  totalDeposit: number | null;
  overShort:    number | null;
}

interface RowOutcome {
  date:                  string;
  before:                GridState | null;
  unapproveVerdict:      string;
  commitOutcome:         string;
  commitReasonCode:      string;
  commitReason:          string;
  after:                 GridState | null;
  classification:        'clean' | 'walked_back' | 'vision_failed' | 'gate_refused' | 'unknown';
  delta: {
    statusChanged:       boolean;
    totalDepositBefore:  number | null;
    totalDepositAfter:   number | null;
    overShortBefore:     number | null;
    overShortAfter:      number | null;
  };
}

function classify(o: Omit<RowOutcome, 'classification'>): RowOutcome['classification'] {
  if (o.commitOutcome === 'saved' && o.after?.status.toLowerCase() === 'approved' && (o.after.totalDeposit ?? 0) > 0 && Math.abs(o.after.overShort ?? 0) <= 0.005) {
    return 'clean';
  }
  if (o.commitReasonCode === 'phantom_shortage_unapproved' || o.commitReasonCode === 'phantom_shortage_unapprove_failed') {
    return 'walked_back';
  }
  if (o.commitReasonCode === 'type_deposit_failed' || o.commitReasonCode === 'vision_approve_failed') {
    return 'vision_failed';
  }
  if (o.commitReasonCode === 'pass' || o.commitReasonCode === 'expected_cash_disagreement' || o.commitReasonCode === 'net_mismatch' || o.commitReasonCode === 'journal_unbalanced' || o.commitReasonCode === 'coherence_variance') {
    return 'gate_refused';
  }
  return 'unknown';
}

async function snapshot(page: any, date: string): Promise<GridState | null> {
  const map = await fetchDSSStatusMap(page, date);
  const r = map.get(LOCATION);
  if (!r) return null;
  return {
    status:       r.approvalStatus ?? 'unknown',
    totalDeposit: r.totalDeposit ?? null,
    overShort:    r.overShort ?? null,
  };
}

function fmt(n: number | null): string {
  if (n === null || n === undefined) return '(null)';
  return `$${n.toFixed(2)}`;
}

async function main() {
  console.log('[remediate] Islamorada phantom-shortage cleanup');
  console.log(`[remediate] target rows: ${ROWS.join(', ')}`);
  console.log(`[remediate] location:    ${LOCATION}`);
  console.log('');

  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
  });
  const context = await browser.newContext({
    viewport:  { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();
  const sink = makeScreenshotSink();
  const user = {
    userId: 'travis-remediate-2026-05-13',
    name:   'Travis Dayton',
    email:  'travis@caobakerycafe.com',
  };

  const outcomes: RowOutcome[] = [];

  try {
    await r365Login(page);
    console.log('[remediate] R365 login OK');
    console.log('');

    for (const date of ROWS) {
      console.log(`──── ${date} ${LOCATION} ────`);
      const before = await snapshot(page, date);
      console.log(`  BEFORE: status=${before?.status} totalDeposit=${fmt(before?.totalDeposit ?? null)} overShort=${fmt(before?.overShort ?? null)}`);

      // 1. probeUnapprove
      let unapproveVerdict = 'unknown';
      try {
        const r: any = await probeUnapprove(date, LOCATION);
        unapproveVerdict = r?.verdict ?? (r?.error ? `error: ${r.error}` : JSON.stringify(r).slice(0, 100));
      } catch (err: any) {
        unapproveVerdict = `threw: ${err?.message ?? err}`;
      }
      console.log(`  unapprove: ${unapproveVerdict}`);

      // 2. run commit graph (vision-types + vision-approves + verifies)
      const formUrls = await getDSSFormUrls(page, date);
      const formUrl  = formUrls.get(LOCATION);
      let commitOutcome    = 'failed';
      let commitReasonCode = 'no_form';
      let commitReason     = 'no formUrl found in grid';
      if (formUrl) {
        const r = await runDSSCommitGraph({
          date,
          location: LOCATION,
          formUrl,
          user,
          page,
          sink,
          previewedAccounting: null,
          source: 'per-row',
          bulkBatchId: null,
        });
        commitOutcome    = r.outcome;
        commitReasonCode = r.reasonCode;
        commitReason     = r.reason ?? '';
      }
      console.log(`  commit:    outcome=${commitOutcome} reason=${commitReasonCode}`);

      const after = await snapshot(page, date);
      console.log(`  AFTER:  status=${after?.status} totalDeposit=${fmt(after?.totalDeposit ?? null)} overShort=${fmt(after?.overShort ?? null)}`);

      const partial = {
        date,
        before,
        unapproveVerdict,
        commitOutcome,
        commitReasonCode,
        commitReason,
        after,
        delta: {
          statusChanged:      (before?.status ?? '') !== (after?.status ?? ''),
          totalDepositBefore: before?.totalDeposit ?? null,
          totalDepositAfter:  after?.totalDeposit ?? null,
          overShortBefore:    before?.overShort ?? null,
          overShortAfter:     after?.overShort ?? null,
        },
      };
      const classification = classify(partial);
      console.log(`  result:    ${classification}`);
      console.log('');
      outcomes.push({ ...partial, classification });
    }
  } finally {
    await browser.close();
    await closeMongo();
  }

  // Final report
  console.log('');
  console.log('═════════════════════════════════════════════════════════════════');
  console.log('FINAL REPORT — Islamorada phantom-shortage remediation 2026-05-13');
  console.log('═════════════════════════════════════════════════════════════════');
  for (const o of outcomes) {
    const beforeStr = `${o.before?.status ?? '?'} dep=${fmt(o.delta.totalDepositBefore)} OS=${fmt(o.delta.overShortBefore)}`;
    const afterStr  = `${o.after?.status ?? '?'} dep=${fmt(o.delta.totalDepositAfter)} OS=${fmt(o.delta.overShortAfter)}`;
    console.log('');
    console.log(`${o.date}  [${o.classification.toUpperCase()}]`);
    console.log(`  before:  ${beforeStr}`);
    console.log(`  after:   ${afterStr}`);
    console.log(`  reason:  ${o.commitReasonCode} — ${o.commitReason.slice(0, 200)}`);
  }
  console.log('');
  console.log('Tally:');
  const tally = { clean: 0, walked_back: 0, vision_failed: 0, gate_refused: 0, unknown: 0 } as Record<RowOutcome['classification'], number>;
  for (const o of outcomes) tally[o.classification] += 1;
  for (const [k, v] of Object.entries(tally)) console.log(`  ${k.padEnd(15)} ${v}`);
}

main().catch((err) => {
  console.error('[remediate] fatal:', err?.stack ?? err);
  process.exit(1);
});
