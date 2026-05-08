// Audit (TDD): the /api/winin/deposits/:id/executed route MUST trigger
// the confirmation-reply send when status transitions to 'executed' and
// confirmationEmail isn't already true. We don't have a server-side TS
// test runner, so this script asserts the contract by reading the
// server's source and confirming the trigger lines are present —
// brittle but better than nothing for a critical path.

import 'dotenv/config';
import { readFileSync } from 'fs';

const SERVER_PATH = '/Users/travisdayton/code/cao-agent-platform/src/server.ts';
const NOTIFY_PATH = '/Users/travisdayton/code/cao-agent-platform/src/winin/notify.ts';
const STORE_PATH  = '/Users/travisdayton/code/cao-agent-platform/src/winin/store.ts';

let exitCode = 0;
function assert(label: string, ok: boolean, detail = ''): void {
  if (ok) console.log(`  ✓ ${label}`);
  else { console.log(`  ✗ ${label} ${detail}`); exitCode = 1; }
}

const serverSrc  = readFileSync(SERVER_PATH, 'utf8');
const notifySrc  = readFileSync(NOTIFY_PATH, 'utf8');
const storeSrc   = readFileSync(STORE_PATH,  'utf8');

console.log('Audit-C: confirmation-reply trigger contract');

// 1. /executed route exists and has the trigger.
const execRouteIdx = serverSrc.indexOf("/api/winin/deposits/:id/executed");
assert('/executed route exists', execRouteIdx >= 0);

// Pull the route handler block (between this line and next app.post/app.get).
const handlerStart = execRouteIdx;
const handlerEnd   = serverSrc.indexOf("app.post('/api/winin/deposits/:id/resend-confirmation'", handlerStart);
const handlerSrc   = serverSrc.slice(handlerStart, handlerEnd > 0 ? handlerEnd : handlerStart + 4000);

assert('handler dynamically imports notify module',
       handlerSrc.includes("import('./winin/notify.js')"));
assert('handler calls sendAndRecordConfirmation',
       handlerSrc.includes('sendAndRecordConfirmation'));
assert('handler gates on doc.status === "executed"',
       handlerSrc.includes("doc.status === 'executed'"));
assert('handler gates on !doc.execution?.error (deposit success)',
       handlerSrc.includes('!doc.execution?.error'));
assert('handler gates on !doc.confirmationEmail?.sent (idempotency)',
       handlerSrc.includes('!doc.confirmationEmail?.sent'));
assert('handler uses void/then so it does not block the worker response',
       handlerSrc.includes('void import') || handlerSrc.includes('.then('));

// 2. Resend endpoint exists.
const resendRouteIdx = serverSrc.indexOf("/api/winin/deposits/:id/resend-confirmation");
assert('/resend-confirmation manual retry endpoint exists', resendRouteIdx >= 0);
assert('/resend-confirmation requires session user (not worker token)',
       serverSrc.slice(resendRouteIdx, resendRouteIdx + 500).includes('requireSessionUser'));

// 3. notify.ts exports the contract pieces.
assert('notify exports sendDepositConfirmation',
       notifySrc.includes('export async function sendDepositConfirmation'));
assert('notify exports recordConfirmationOutcome',
       notifySrc.includes('export async function recordConfirmationOutcome'));
assert('notify exports sendAndRecordConfirmation',
       notifySrc.includes('export async function sendAndRecordConfirmation'));
assert('notify exports buildConfirmationBody (testable)',
       notifySrc.includes('export function buildConfirmationBody'));

// 4. notify refuses on bad doc state (defense in depth).
assert('sendDepositConfirmation refuses if status !== executed',
       notifySrc.includes("doc.status !== 'executed'"));
assert('sendDepositConfirmation refuses if execution.error',
       notifySrc.includes('doc.execution?.error'));
assert('sendDepositConfirmation refuses if no source configured',
       notifySrc.includes('no Winin deposit source configured'));
assert('sendDepositConfirmation refuses on non-gmail provider (current scope)',
       notifySrc.includes("currently supports gmail only"));

// 5. store: confirmationEmail field present on doc.
assert('WininDepositDoc has optional confirmationEmail field',
       storeSrc.includes('confirmationEmail?:'));

// 6. wallet: language field threaded through (G-7).
assert('WininWalletLookup has optional language field',
       storeSrc.includes('language?:'));

// 7. notify uses balance-delta over email amount (regression on D-006).
assert('buildConfirmationBody prefers balance delta',
       notifySrc.includes('balanceAfter') && notifySrc.includes('balanceBefore'));

// 8. notify swallows errors in the fire-and-forget path.
assert('sendAndRecordConfirmation has top-level try/catch',
       notifySrc.match(/sendAndRecordConfirmation[\s\S]*?try\s*{[\s\S]*?catch/));

console.log(`\nAudit-C: ${exitCode === 0 ? 'PASS' : 'FAIL'}`);
process.exit(exitCode);
