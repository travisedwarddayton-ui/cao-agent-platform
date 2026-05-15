#!/usr/bin/env tsx
// Local probe of the interactive UEM login state machine.
//
// Runs `startUemLogin` against the REAL UEM with operator-supplied
// credentials. Reports each state transition so we can see whether our
// selector vocabulary matches UEM's current login form. Used purely as
// a one-off harness; not wired into production.
//
// Usage:
//   UEM_EMAIL='…' UEM_PASSWORD='…' npx tsx scripts/test-uem-login.ts
//
// Will print each snapshot the state machine produces. If it prompts for
// 2FA or CAPTCHA, read the snapshot and re-run with UEM_CONTINUE_CODE set.

import { startUemLogin, continueUemLogin, peekUemLogin } from '../src/reconciliation/uem-interactive-login.js';

async function main() {
  const email = process.env.UEM_EMAIL;
  const password = process.env.UEM_PASSWORD;
  if (!email || !password) {
    console.error('Set UEM_EMAIL and UEM_PASSWORD env vars.');
    process.exit(1);
  }

  console.log('▶ startUemLogin({ email, password: <redacted> })');
  const t0 = Date.now();
  let snap = await startUemLogin({ email, password });
  console.log(`◀ ${Date.now() - t0} ms`);
  console.log({
    status:       snap.status,
    message:      snap.message,
    reasonCode:   snap.reasonCode,
    hasCaptcha:   !!snap.captchaImage,
    captchaBytes: snap.captchaImage ? snap.captchaImage.length : 0,
    sessionId:    snap.sessionId,
  });

  // If we got a 2FA / CAPTCHA prompt and the operator provided a code in
  // env, feed it back through continueUemLogin to test that path too.
  const continueCode = process.env.UEM_CONTINUE_CODE;
  if (continueCode && (snap.status === 'awaiting_2fa' || snap.status === 'awaiting_captcha')) {
    console.log(`▶ continueUemLogin({ code: ${continueCode.replace(/./g, '*')} })`);
    snap = await continueUemLogin({ sessionId: snap.sessionId, code: continueCode });
    console.log({
      status:     snap.status,
      message:    snap.message,
      reasonCode: snap.reasonCode,
    });
  }

  // Poll a few times in case the page is still settling.
  for (let i = 0; i < 5 && snap.status !== 'success' && snap.status !== 'failed' && snap.status !== 'invalid_credentials' && snap.status !== 'blocked_by_bot_detection'; i++) {
    await new Promise(r => setTimeout(r, 2000));
    const fresh = peekUemLogin(snap.sessionId);
    if (fresh) {
      console.log(`peek[${i}]: ${fresh.status} — ${fresh.message}`);
      snap = fresh;
    }
  }

  console.log('Final:', { status: snap.status, reasonCode: snap.reasonCode });
}

main().then(
  () => process.exit(0),
  err => { console.error('test failed:', err); process.exit(1); },
);
