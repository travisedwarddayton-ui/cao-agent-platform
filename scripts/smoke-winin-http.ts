// HTTP smoke test for the Winin routes: POST /api/winin/deposits and
// POST /api/winin/deposits/:id/executed using the worker token header.
//
// Assumes the server is already running on PORT and WININ_WORKER_TOKEN is set.

import { strict as assert } from 'node:assert';
import dotenv from 'dotenv';
dotenv.config();

const PORT  = process.env.PORT  || '3100';
const TOKEN = process.env.WININ_WORKER_TOKEN;
if (!TOKEN) {
  console.error('WININ_WORKER_TOKEN must be set to run this test.');
  process.exit(1);
}
const BASE = `http://127.0.0.1:${PORT}`;
const log = (m: string) => console.log(`[http-smoke] ${m}`);

async function req(
  method: string, path: string,
  body?: any,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let parsed: any;
  try { parsed = text ? JSON.parse(text) : null; }
  catch { parsed = text; }
  return { status: r.status, body: parsed };
}

const workerHeaders = { 'X-Winin-Worker-Token': TOKEN };
const PROPOSAL_ID = 'winin-http-smoke-0001';

async function main() {
  const now = new Date().toISOString();

  log('1. POST /api/winin/deposits WITHOUT worker token → 401');
  let r = await req('POST', '/api/winin/deposits', {
    emailId: 'http-smoke-0001', emailFrom: 'x', emailSubject: 's', receivedAt: now,
    extracted: { customerName: 'T', phone: '5555555555', amount: 10, promoCode: null, isFirstDeposit: false, rawMessage: '' },
    wallet:    { phone: '5555555555', customer: 'T', balance: 0 },
  });
  assert.equal(r.status, 401, `expected 401, got ${r.status} body=${JSON.stringify(r.body)}`);
  log('  ✓ unauthenticated request rejected');

  log('2. POST /api/winin/deposits with invalid body → 400');
  r = await req('POST', '/api/winin/deposits', { nope: true }, workerHeaders);
  assert.equal(r.status, 400, `expected 400, got ${r.status} body=${JSON.stringify(r.body)}`);
  log(`  ✓ 400 on invalid body: ${r.body.error}`);

  log('3. POST /api/winin/deposits happy path → 201 (autonomous auto-approve)');
  r = await req('POST', '/api/winin/deposits', {
    emailId: 'http-smoke-0001', emailFrom: 'deposits@winpr', emailSubject: 'Deposit request',
    receivedAt: now,
    extracted: { customerName: 'Smoke Tester', phone: '5555555555', amount: 42.5, promoCode: null, isFirstDeposit: false, rawMessage: 'http smoke', source: 'ATH Movil', defaultReason: 'ATH Movil 5/9/2026 1230pm Dev' },
    wallet:    { phone: '5555555555', customer: 'Smoke Tester', balance: 10 },
  }, workerHeaders);
  assert.equal(r.status, 201, `expected 201, got ${r.status} body=${JSON.stringify(r.body)}`);
  assert.equal(r.body._id, PROPOSAL_ID);
  assert.equal(r.body.status, 'approved', 'matched row auto-approves at submit time');
  assert.equal(r.body.approvedBy, 'auto', 'audit trail identifies bot decision');
  assert.equal(r.body.approvedAmount, 42.5);
  assert.equal(r.body.approvedNote, 'ATH Movil 5/9/2026 1230pm Dev');
  assert.equal(r.body.match.overall, 'match');
  log(`  ✓ proposal created: ${r.body._id} status=approved approvedBy=auto match=match`);

  log('4. GET /api/winin/deposits WITHOUT any auth → 401');
  r = await req('GET', '/api/winin/deposits');
  assert.equal(r.status, 401, `expected 401, got ${r.status} body=${JSON.stringify(r.body)}`);
  log('  ✓ unauthenticated GET is rejected');

  log('5. GET /api/winin/deposits WITH worker token → 200 (worker polls ledger)');
  r = await req('GET', '/api/winin/deposits', undefined, workerHeaders);
  assert.equal(r.status, 200, `expected 200, got ${r.status}`);
  log('  ✓ worker token unlocks GET so the execute-mode poller can run');

  log('5b. POST /approve WITH only worker token → 403 (manual-override path remains human-only)');
  // The /approve route still requires a session user — autonomous mode uses
  // approvedBy='auto' set inside submitProposal, NOT this route. The route
  // remains for manual-override cases (e.g. a future operator UI re-approving
  // a previously-rejected row); it correctly refuses worker-only auth.
  r = await req('POST', `/api/winin/deposits/${PROPOSAL_ID}/approve`, {}, workerHeaders);
  assert.equal(r.status, 403, `expected 403, got ${r.status}`);
  log(`  ✓ approve refuses worker-only auth: ${r.body.detail}`);

  log('6. POST /api/winin/deposits/:id/executed happy path → 200');
  // Row is already 'approved' from autonomous-mode submit. The worker calls
  // /executed directly with the deposit outcome — no manual approval step.
  const { getDb, closeMongo } = await import('../src/db/mongo.js');
  const db = await getDb();

  r = await req('POST', `/api/winin/deposits/${PROPOSAL_ID}/executed`, {
    txId: 'tx-http-smoke', balanceBefore: 10, balanceAfter: 52.5,
    voucherApplied: null, evidenceScreenshot: null, error: null,
  }, workerHeaders);
  assert.equal(r.status, 200, `expected 200, got ${r.status} body=${JSON.stringify(r.body)}`);
  assert.equal(r.body.status, 'executed');
  assert.equal(r.body.execution.txId, 'tx-http-smoke');
  log(`  ✓ execution recorded: ${r.body.execution.txId} $${r.body.execution.balanceBefore} → $${r.body.execution.balanceAfter}`);

  log('7. POST /api/winin/deposits/:id/executed again → 409 (illegal transition)');
  r = await req('POST', `/api/winin/deposits/${PROPOSAL_ID}/executed`, {
    txId: 'tx-http-smoke-dup', balanceBefore: 10, balanceAfter: 52.5,
    voucherApplied: null, evidenceScreenshot: null, error: null,
  }, workerHeaders);
  assert.equal(r.status, 409, `expected 409, got ${r.status}`);
  log(`  ✓ conflict on second execute: ${r.body.error}`);

  log('8. POST /api/winin/deposits/:id/executed missing txId → 400');
  r = await req('POST', `/api/winin/deposits/${PROPOSAL_ID}/executed`, {
    balanceBefore: 0, balanceAfter: 0, voucherApplied: null, evidenceScreenshot: null, error: null,
  }, workerHeaders);
  assert.equal(r.status, 400, `expected 400, got ${r.status}`);
  log(`  ✓ 400 on missing txId: ${r.body.error}`);

  // Cleanup
  await db.collection('winin_deposits').deleteOne({ _id: PROPOSAL_ID } as any);
  await closeMongo();

  log('ALL 8 HTTP CHECKS PASSED ✓');
}

main().catch(err => { console.error('[http-smoke] FAILED:', err); process.exit(1); });
