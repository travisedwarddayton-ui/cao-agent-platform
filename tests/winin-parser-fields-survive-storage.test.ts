// Fields the parser extracts must survive the trip into storage.
//
// THE LOSS THIS COMES FROM (2026-08-04)
// ─────────────────────────────────────
// `submitProposal` and `submitAwaitingLookupProposal` do not persist the object
// the parser returned — they rebuild `extracted` from a hand-written whitelist.
// Two fields the parser emits were never on it, so they were dropped in silence:
//
//   athTimestamp   the ATH payment instant. computeIdempotencyKey returns null
//                  without it, and the caller falls back to the Gmail
//                  message-id — which changes on a resend. Measured: 0 of 179
//                  stored deposits carried a resend-stable key. The guard
//                  written specifically to stop a double-credit had never once
//                  been armed.
//
//   customerEmail  the identity gate's email fallback. computeMatch passes
//                  `extracted.customerEmail` to identityConfirmed, and it was
//                  always undefined, so commit 3fb0e49 ("email-address fallback
//                  for no-name deposits") has been inert since 2026-07-22.
//                  Confirmed live on two deposits: 7873682380 (Omar Landor,
//                  landortorres1229@…) and 7876886948 (yan torres, IWCS
//                  'Jose Yandel', yandeltorres50@…) — both hold today and both
//                  would confirm on the email the parser already extracted.
//
// A whitelist is the right shape here (it is what stops unvetted keys reaching
// the money path), so the fix is not to widen it blindly — it is to make a
// silent drop impossible to reintroduce. That is what the last test does: it
// parses a real ATH body and asserts every field the parser produced is either
// stored or NAMED in the deliberate-exclusion list below.
//
// NOTE: this file adds `athTimestamp` only. `customerEmail` is a separate
// decision — it widens auto-approval, and on the current queue it flips two
// held deposits to auto-credit with no human. That is Travis's call, not a
// side effect of a dedup fix.

import { describe, it, expect } from 'vitest';
import { parseDepositEmail } from '../src/winin/parser.js';
import { athPaymentRef } from '../src/winin/idempotency.js';

const ATH_BODY = [
  '¡Hola The Stadium!', '', 'Recibiste un pago exitosamente.', '', '*✓*', '',
  '*Cantidad:* $20.00', '', '*Desde:* Julio Rodríguez-(787) 450-3261', '',
  '*Email:* j.rodriguez580602@gmail.com', '',
  '*Fecha:* Aug/04/2026, 12:28:17 AM', '', '*Mensaje:*', '', 'Gracias,',
].join('\r\n');

const parsed = () => {
  const r = parseDepositEmail({
    source:     'ATH-Móvil',
    subject:    'Julio Rodríguez-(787) 450-3261 te pagó $20.00',
    body:       ATH_BODY,
    receivedAt: new Date('2026-08-04T04:28:20Z'),
  } as any);
  if (!r.ok) throw new Error(`fixture stopped parsing: ${r.reason}`);
  return r.extracted as any;
};

// Parser output that storage deliberately does NOT persist, with the reason.
// Anything here is an explicit decision; anything NOT here must round-trip.
const DELIBERATELY_NOT_STORED: Record<string, string> = {
  customerEmail:
    'widens auto-approval (identityConfirmed email fallback) — pending an ' +
    'explicit decision, see the header note',
};

describe('the parser still extracts what the money path depends on', () => {
  it('produces the ATH payment instant', () => {
    expect(parsed().athTimestamp).toBe('2026-08-04T04:28:17.000Z');
  });

  it('that instant is what makes the payment ref resend-stable', () => {
    // approve-and-execute feeds athPaymentRef into `transaction_ref`, which is
    // what computeIdempotencyKey then hashes. So this ref IS the dedup identity.
    const e = parsed();
    expect(athPaymentRef({
      source: 'ATH-Móvil', customer_phone: e.phone,
      amount_cents: Math.round(e.amount * 100), athTimestamp: e.athTimestamp,
    } as any)).toBe('ATH-7874503261-2000-2026-08-04T04:28:17.000Z');

    // Without it there is no ref, and the caller falls back to `emailId` —
    // which a resend of the SAME payment changes.
    expect(athPaymentRef({
      source: 'ATH-Móvil', customer_phone: e.phone,
      amount_cents: Math.round(e.amount * 100), athTimestamp: undefined,
    } as any)).toBeNull();
  });

  it('a resend of the same payment derives the SAME ref', () => {
    const first = parsed();
    const resend = parseDepositEmail({
      source: 'ATH-Móvil',
      subject: 'Julio Rodríguez-(787) 450-3261 te pagó $20.00',
      body: ATH_BODY,
      receivedAt: new Date('2026-08-04T09:41:02Z'),   // different delivery time
    } as any);
    expect(resend.ok).toBe(true);
    const ref = (x: any) => athPaymentRef({
      source: 'ATH-Móvil', customer_phone: x.phone,
      amount_cents: Math.round(x.amount * 100), athTimestamp: x.athTimestamp,
    } as any);
    expect(ref((resend as any).extracted)).toBe(ref(first));
    expect(ref(first)).not.toBeNull();
  });
});

describe('no parser field is dropped by the storage whitelist without a reason', () => {
  it('every extracted field is either persisted or named as excluded', async () => {
    // The whitelists live inside submitProposal / submitAwaitingLookupProposal,
    // so read the source and check each parser key appears in both.
    const fs = await import('node:fs/promises');
    const url = await import('node:url');
    const src = await fs.readFile(
      url.fileURLToPath(new URL('../src/winin/store.ts', import.meta.url)), 'utf8');

    const bodies = [...src.matchAll(
      /const extracted: WininExtractedFields = \{([\s\S]*?)\n  \};/g)].map(m => m[1]);
    expect(bodies.length).toBeGreaterThanOrEqual(2);   // both submit paths

    const missing: string[] = [];
    for (const key of Object.keys(parsed())) {
      if (key in DELIBERATELY_NOT_STORED) continue;
      bodies.forEach((b, i) => {
        if (!b.includes(`${key}:`)) missing.push(`${key} (whitelist #${i + 1})`);
      });
    }
    expect(missing,
      `parser fields dropped on the way into storage: ${missing.join(', ')}. ` +
      'Add them to the whitelist, or name them in DELIBERATELY_NOT_STORED with ' +
      'the reason. Silent drops cost us the resend-stable dedup key for 179 ' +
      'deposits.').toEqual([]);
  });
});
