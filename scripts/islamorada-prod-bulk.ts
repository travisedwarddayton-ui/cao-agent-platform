// Bulk preview→commit loop for Islamorada's remaining APPROVE-eligible rows.
//
// Per date:
//   1. mode='preview'  → bundle saved, previewId returned
//   2. mode='commit'   → fresh gate, snapshot diff, vision click, grid verify
//
// Failures don't abort — each date is independent. Final summary reports
// per-row verdict + final grid status.
//
// Usage: tsx scripts/islamorada-prod-bulk.ts

import 'dotenv/config';
import { approveViaVision } from '../src/reconciliation/approve-via-vision.js';
import { closeMongo } from '../src/db/mongo.js';

// Strict-zero passing candidates (verified by islamorada-full-gate today).
// Override via CLI: `tsx scripts/islamorada-prod-bulk.ts 2026-05-04,2026-05-02`
const DEFAULT_DATES = [
  '2026-04-23', '2026-04-25', '2026-04-27',
  '2026-04-30', '2026-05-02', '2026-05-04',
];
const DATES = process.argv[2]
  ? process.argv[2].split(',').map(s => s.trim())
  : DEFAULT_DATES;

const user = {
  userId: 'travis-prod-test',
  name:   'Travis Dayton',
  email:  process.env.OPERATOR_EMAIL ?? 'travis@caobakerycafe.com',
};

interface RowResult {
  date:         string;
  previewId:    string | null;
  previewMs:    number;
  committed:    boolean;
  commitMs:     number;
  finalStatus:  string | null;
  reason:       string;
  totalTokens:  number;
}

(async () => {
  const results: RowResult[] = [];

  console.log(`[bulk] starting ${DATES.length} preview→commit pairs for Islamorada`);
  console.log(`[bulk] user=${user.email}\n`);

  for (let i = 0; i < DATES.length; i++) {
    const date = DATES[i];
    console.log(`\n══ [${i + 1}/${DATES.length}] ${date} ══════════════════════════════════════`);

    const row: RowResult = {
      date, previewId: null, previewMs: 0, committed: false, commitMs: 0,
      finalStatus: null, reason: '', totalTokens: 0,
    };

    // ── PREVIEW ────────────────────────────────────────────────────────
    let previewId: string | undefined;
    try {
      const t0 = Date.now();
      const pv = await approveViaVision({
        mode:      'preview',
        date,
        locations: ['Islamorada'],
        user,
        previewTtlMinutes: 60,
      });
      row.previewMs = Date.now() - t0;
      previewId = pv.previewId;
      row.previewId = previewId ?? null;
      const ar = pv.agentRuns['Islamorada'];
      if (ar) row.totalTokens += ar.inputTokens + ar.outputTokens;
      console.log(`  PREVIEW   previewId=${previewId} (${(row.previewMs/1000).toFixed(1)}s)`);
    } catch (err: any) {
      row.reason = `preview error: ${err?.message ?? err}`;
      console.log(`  PREVIEW   ✗ ${row.reason}`);
      results.push(row);
      continue;
    }
    if (!previewId) {
      row.reason = 'preview returned no previewId';
      console.log(`  PREVIEW   ✗ ${row.reason}`);
      results.push(row);
      continue;
    }

    // ── COMMIT ─────────────────────────────────────────────────────────
    try {
      const t0 = Date.now();
      const cm = await approveViaVision({
        mode:      'commit',
        date,
        locations: ['Islamorada'],
        user,
        previewId,
      });
      row.commitMs = Date.now() - t0;
      const ar = cm.agentRuns['Islamorada'];
      if (ar) row.totalTokens += ar.inputTokens + ar.outputTokens;
      const verified = cm.gridVerification?.['Islamorada']?.approvalStatus ?? null;
      row.finalStatus = verified;
      row.committed   = cm.saved.includes('Islamorada');
      row.reason      = cm.reasons['Islamorada'] ?? '';
      const verdict = row.committed ? '✓ APPROVED' : '✗ FAILED';
      console.log(`  COMMIT    ${verdict}  finalStatus=${verified ?? 'n/a'}  (${(row.commitMs/1000).toFixed(1)}s)`);
      if (!row.committed) console.log(`            reason: ${row.reason.slice(0, 160)}`);
    } catch (err: any) {
      row.reason = `commit error: ${err?.message ?? err}`;
      console.log(`  COMMIT    ✗ ${row.reason}`);
    }

    results.push(row);
  }

  // ── Final summary ──────────────────────────────────────────────────────
  console.log('\n\n' + '═'.repeat(82));
  console.log('BULK COMMIT SUMMARY · Islamorada · ' + DATES.length + ' rows');
  console.log('═'.repeat(82));
  console.log('Date'.padEnd(13) + 'Verdict'.padEnd(14) + 'Final status'.padEnd(15) + 'Tokens'.padStart(8) + 'Total time'.padStart(12));
  console.log('-'.repeat(82));
  for (const r of results) {
    const verdict = r.committed ? '✓ APPROVED' : '✗ FAILED';
    const totalSec = ((r.previewMs + r.commitMs) / 1000).toFixed(1);
    console.log(
      r.date.padEnd(13) +
      verdict.padEnd(14) +
      (r.finalStatus ?? '—').padEnd(15) +
      String(r.totalTokens).padStart(8) +
      `${totalSec}s`.padStart(12),
    );
    if (!r.committed && r.reason) {
      console.log(`              ↳ ${r.reason.slice(0, 100)}`);
    }
  }
  const approved = results.filter(r => r.committed).length;
  const totalCost = results.reduce((s, r) => s + (r.totalTokens / 1_000_000) * 6, 0);
  const totalTime = results.reduce((s, r) => s + r.previewMs + r.commitMs, 0);
  console.log('-'.repeat(82));
  console.log(`Approved: ${approved}/${results.length}  ·  Total tokens: ${results.reduce((s, r) => s + r.totalTokens, 0).toLocaleString()}  ·  Cost: $${totalCost.toFixed(2)}  ·  Wall: ${(totalTime/60_000).toFixed(1)}min`);

  await closeMongo().catch(() => {});
  process.exit(approved === results.length ? 0 : 1);
})().catch(async (e) => {
  console.error('FATAL:', e?.message ?? e);
  await closeMongo().catch(() => {});
  process.exit(1);
});
