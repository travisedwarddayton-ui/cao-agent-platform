// Same-day expected net for the post-commit CONFIRM gate (WININ-001 backstop).
//
// The sidecar's confirm_net_reconciled node compares the customer's NET IWCS
// deposits (all actors) for the deposit's DAY against what we believe they
// should have — and HOLDS on an over-credit (a duplicate/manual employee post).
// "What they should have" = the sum of THIS customer's ATH deposits for that day
// that we are responsible for crediting.
//
// Windowing MUST match the sidecar, which derives the day from the idempotency
// key (WININ-YYYYMMDD, = the email receipt date in UTC — see idempotency.ts). So
// we window proposals by their receivedAt UTC day, keyed off the same YYYYMMDD.
//
// Safety direction: this feeds a gate that only HOLDS (never posts). Under-
// counting the expected total makes a false over-credit hold (safe — money
// already moved, just flagged for review); over-counting could mask a real
// double. So we count only proposals we're actually on the hook for — status
// approved or executed — and never pending/rejected.

import { listProposals } from './store.js';
import type { WininDepositDoc } from './store.js';

/** UTC YYYYMMDD for a Date/date-string, or null when unparseable. */
export function utcYyyymmdd(v: Date | string | undefined | null): string | null {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}` +
         `${String(d.getUTCDate()).padStart(2, '0')}`;
}

/** The YYYYMMDD embedded in a WININ-YYYYMMDD-… idempotency key, or null. */
export function keyYyyymmdd(idempotencyKey: string | null | undefined): string | null {
  const m = /(\d{4})(\d{2})(\d{2})/.exec(idempotencyKey ?? '');
  return m ? `${m[1]}${m[2]}${m[3]}` : null;
}

type ListFn = typeof listProposals;

/** Sum (in cents) of this customer's approved+executed ATH deposits whose
 *  receivedAt UTC day equals `dayYmd`. Returns 0 when nothing matches. Pure but
 *  for the injected `listFn` (defaults to the Mongo-backed listProposals), so it
 *  is unit-testable without a database. */
export async function sameDayExpectedNetCents(
  phone: string,
  dayYmd: string,
  listFn: ListFn = listProposals,
): Promise<number> {
  const rows = (await listFn({
    phone,
    status: ['approved', 'executed'],
    limit: 500,
  })) as WininDepositDoc[];

  let cents = 0;
  for (const r of rows) {
    if (utcYyyymmdd(r.receivedAt as Date | string) !== dayYmd) continue;
    const amt = r.extracted?.amount ?? 0;
    if (Number.isFinite(amt) && amt > 0) cents += Math.round(amt * 100);
  }
  return cents;
}
