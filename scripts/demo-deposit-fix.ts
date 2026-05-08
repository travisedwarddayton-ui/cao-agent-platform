// Proof-of-fix for the Deposit1=$0 bug.
//
// Picks one (date, location) row, captures R365 form state BEFORE, runs
// preview → commit through the updated approveViaVision (which now writes
// Deposit1 before the vision agent clicks Approve), captures R365 form
// state AFTER. Side-by-side diff shows Deposit1, dm_TotalDeposit,
// dm_OverShort, dm_ApprovalStatus before vs after.
//
// Usage: tsx scripts/demo-deposit-fix.ts <date> <location>
// Example: tsx scripts/demo-deposit-fix.ts 2026-05-06 "Bird Road"

import 'dotenv/config';
import { chromium } from 'playwright';
import { r365Login, getDSSFormUrls } from '../src/reconciliation/dss-workflow.js';
import { approveViaVision } from '../src/reconciliation/approve-via-vision.js';
import { closeMongo } from '../src/db/mongo.js';

const date     = process.argv[2];
const location = process.argv[3];
if (!date || !location) {
  console.error('usage: tsx scripts/demo-deposit-fix.ts <date> <location>');
  process.exit(2);
}

const user = {
  userId: 'travis-prod-test',
  name:   'Travis Dayton',
  email:  process.env.OPERATOR_EMAIL ?? 'travis@caobakerycafe.com',
};

interface FormSnapshot {
  Deposit1:           number | null;
  dm_TotalDeposit:    number | null;
  dm_OverShort:       number | null;
  dm_NetSales:        number | null;
  dm_ApprovalStatus:  number | null;  // 1 = Unapproved, 2 = Approved
  approvalStatus:     number | null;
}

async function captureFormState(formUrl: string): Promise<FormSnapshot> {
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
  });
  const ctx = await browser.newContext({
    viewport:  { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await ctx.newPage();
  try {
    await r365Login(page);
    await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
    await page.waitForTimeout(2_500);
    const frame = page.frames().find(f => /DailySalesSummary/i.test(f.url()));
    if (!frame) throw new Error('iframe did not load');
    const formId = formUrl.split('/').pop()!;
    const body = await frame.evaluate(async (id) => {
      const r = await fetch(`/ServiceStack/DailySalesSummaries/${id}`, {
        credentials: 'include',
        headers:     { Accept: 'application/json' },
      });
      if (!r.ok) return { __error: `HTTP ${r.status}` };
      return await r.json();
    }, formId);
    if ((body as any).__error) throw new Error((body as any).__error);
    const m = (body as any).model || {};
    return {
      Deposit1:          m.Deposit1          == null ? null : Number(m.Deposit1),
      dm_TotalDeposit:   m.dm_TotalDeposit   == null ? null : Number(m.dm_TotalDeposit),
      dm_OverShort:      m.dm_OverShort      == null ? null : Number(m.dm_OverShort),
      dm_NetSales:       m.dm_NetSales       == null ? null : Number(m.dm_NetSales),
      dm_ApprovalStatus: m.dm_ApprovalStatus == null ? null : Number(m.dm_ApprovalStatus),
      approvalStatus:    m.approvalStatus    == null ? null : Number(m.approvalStatus),
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

function fmt(n: number | null): string {
  if (n == null) return 'null';
  return `$${n.toFixed(2)}`;
}

(async () => {
  console.log(`[demo] target: ${location}  ${date}\n`);

  // ── A) Resolve form URL ────────────────────────────────────────────────
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
  });
  const ctx = await browser.newContext({
    viewport:  { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await ctx.newPage();
  let formUrl: string | undefined;
  try {
    await r365Login(page);
    const formUrls = await getDSSFormUrls(page, date);
    formUrl = formUrls.get(location);
  } finally {
    await browser.close().catch(() => {});
  }
  if (!formUrl) { console.error(`No DSS row found in R365 for ${location} on ${date}`); process.exit(1); }
  console.log(`[demo] form URL: ${formUrl}\n`);

  // ── B) Snapshot BEFORE ─────────────────────────────────────────────────
  console.log('═'.repeat(70));
  console.log('BEFORE — R365 form state');
  console.log('═'.repeat(70));
  const before = await captureFormState(formUrl);
  console.log(`  Deposit1:           ${fmt(before.Deposit1)}`);
  console.log(`  dm_TotalDeposit:    ${fmt(before.dm_TotalDeposit)}`);
  console.log(`  dm_OverShort:       ${fmt(before.dm_OverShort)}`);
  console.log(`  dm_NetSales:        ${fmt(before.dm_NetSales)}`);
  console.log(`  dm_ApprovalStatus:  ${before.dm_ApprovalStatus}  (1=Unapproved, 2=Approved)`);

  if (before.dm_ApprovalStatus === 2) {
    console.error('\n✗ Row is already Approved — pick a different (date, location).');
    process.exit(1);
  }

  // ── C) PREVIEW ─────────────────────────────────────────────────────────
  console.log('\n' + '═'.repeat(70));
  console.log('STEP 1 — PREVIEW');
  console.log('═'.repeat(70));
  const pv = await approveViaVision({
    mode:              'preview',
    date,
    locations:         [location],
    user,
    previewTtlMinutes: 30,
  });
  console.log(`  previewId: ${pv.previewId}`);
  console.log(`  saved:     ${pv.saved.join(', ') || '(none)'}`);
  console.log(`  failed:    ${pv.failed.join(', ') || '(none)'}`);
  console.log(`  reason:    ${pv.reasons[location] ?? '(none)'}`);
  if (!pv.previewId) { console.error('preview did not return a previewId'); process.exit(1); }

  // ── D) COMMIT ──────────────────────────────────────────────────────────
  console.log('\n' + '═'.repeat(70));
  console.log('STEP 2 — COMMIT  (writes Deposit1 + clicks Approve)');
  console.log('═'.repeat(70));
  const cm = await approveViaVision({
    mode:      'commit',
    date,
    locations: [location],
    user,
    previewId: pv.previewId,
  });
  console.log(`  saved:     ${cm.saved.join(', ') || '(none)'}`);
  console.log(`  failed:    ${cm.failed.join(', ') || '(none)'}`);
  console.log(`  reason:    ${cm.reasons[location] ?? '(none)'}`);
  if (cm.gridVerification?.[location]) {
    console.log(`  grid says: ${cm.gridVerification[location].approvalStatus}`);
  }

  // ── E) Snapshot AFTER ─────────────────────────────────────────────────
  console.log('\n' + '═'.repeat(70));
  console.log('AFTER — R365 form state');
  console.log('═'.repeat(70));
  const after = await captureFormState(formUrl);
  console.log(`  Deposit1:           ${fmt(after.Deposit1)}`);
  console.log(`  dm_TotalDeposit:    ${fmt(after.dm_TotalDeposit)}`);
  console.log(`  dm_OverShort:       ${fmt(after.dm_OverShort)}`);
  console.log(`  dm_NetSales:        ${fmt(after.dm_NetSales)}`);
  console.log(`  dm_ApprovalStatus:  ${after.dm_ApprovalStatus}  (1=Unapproved, 2=Approved)`);

  // ── F) Side-by-side diff ──────────────────────────────────────────────
  console.log('\n' + '═'.repeat(70));
  console.log('PROOF — before / after');
  console.log('═'.repeat(70));
  const fields: Array<keyof FormSnapshot> = [
    'Deposit1', 'dm_TotalDeposit', 'dm_OverShort', 'dm_ApprovalStatus',
  ];
  console.log('Field'.padEnd(22) + 'BEFORE'.padStart(14) + 'AFTER'.padStart(14) + '   Δ');
  console.log('-'.repeat(60));
  for (const f of fields) {
    const a = (before[f] as number | null);
    const b = (after[f]  as number | null);
    const delta = (a != null && b != null) ? (b - a) : null;
    const deltaStr = delta == null ? '—' : (delta > 0 ? `+${delta.toFixed(2)}` : delta.toFixed(2));
    console.log(
      String(f).padEnd(22) +
      fmt(a).padStart(14) +
      fmt(b).padStart(14) +
      `   ${deltaStr}`,
    );
  }

  const success =
    after.dm_ApprovalStatus === 2 &&
    after.Deposit1 != null && after.Deposit1 > 0 &&
    after.dm_OverShort != null && Math.abs(after.dm_OverShort) < 0.01;

  console.log('\n' + (success
    ? '✓ FIX VERIFIED — row Approved, Deposit1 populated, dm_OverShort = $0.00'
    : '✗ Fix did not verify — see fields above'));

  await closeMongo().catch(() => {});
  process.exit(success ? 0 : 1);
})().catch(async e => {
  console.error('FATAL:', e?.message ?? e);
  await closeMongo().catch(() => {});
  process.exit(1);
});
