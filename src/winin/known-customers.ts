// Independent corroboration for the IWCS customer lookup.
//
// WHY THIS EXISTS
// ───────────────
// Measured 2026-08-03 across every transaction carrying a wallet read:
//
//   lookup returned NOT FOUND      27
//     customer provably EXISTS     26   <- WRONG
//     no evidence of existence      1
//   accuracy on that class        3.7%
//   OVERALL lookup accuracy      64.9%
//
// 26 of 27 "not found" verdicts were about customers we can prove exist. The
// reader fails to see people who are there, silently — HTTP 200, no error, no
// complianceBlock. Reproduced by hand: /iwcs-customer-lookup answered
// {found:false, customer_name:null} for a customer whose IWCS customer-details
// page was rendered on screen at that moment.
//
// A single unreliable observer cannot be made reliable by trusting it harder.
// So this adds a SECOND, INDEPENDENT source: the lakehouse mirror of IWCS that
// the ledger-sync cron already maintains. If a phone has IWCS transaction
// history, or was scraped, or appears in the account map, that customer exists
// — regardless of what today's read claims.
//
// Coverage of the 26 wrong verdicts, measured:
//   Mongo prior successful read   11 / 26
//   lakehouse mirror              26 / 26   <- this
//
// WHAT IT DELIBERATELY DOES NOT DO
// ────────────────────────────────
// It never turns "not found" into a credit. It can only make a verdict MORE
// conservative — an absence contradicted by the mirror is downgraded to
// "inconclusive" (hold for review). A phone the mirror does not know is also
// held: absence from our mirror is not evidence of absence from IWCS, and a
// genuinely new customer's first-ever deposit looks exactly like that.
//
// Failure is fail-safe: if the lakehouse cannot be read the answer is
// `unknown`, which holds. A broken corroborator must never license a rejection.

import path from 'path';

/** Where the CAO lakehouse is mounted inside the agents container. */
const LANCE_DIR = process.env.LAKEHOUSE_LANCE_DIR || '/lakehouse/lance/CAO';

/** Tables that constitute proof a phone belongs to a real IWCS customer, and
 *  the column carrying the phone in each. All three are written by successful
 *  IWCS reads, so presence is positive evidence. */
const SOURCES: Array<{ table: string; column: string }> = [
  { table: 'iwcs_ledger',            column: 'customer_phone' },
  { table: 'iwcs_ledger_scrapes',    column: 'customer_phone' },
  { table: 'winin_customer_accounts', column: 'phone' },
];

const TTL_MS = Number(process.env.WININ_KNOWN_CUSTOMERS_TTL_MS) || 10 * 60 * 1000;

let _cache: Set<string> | null = null;
let _loadedAt = 0;
let _inFlight: Promise<Set<string>> | null = null;

/** Digits only. The mirror and the ATH parser disagree on formatting often
 *  enough that comparing raw strings silently misses matches. */
export function normalizePhone(p: string | null | undefined): string {
  return String(p ?? '').replace(/\D/g, '');
}

async function loadKnownPhones(): Promise<Set<string>> {
  const out = new Set<string>();
  const lancedb = await import('@lancedb/lancedb');
  const db = await lancedb.connect(LANCE_DIR);
  for (const { table, column } of SOURCES) {
    try {
      const t = await db.openTable(table);
      const rows = await t.query().select([column]).limit(100_000).toArray();
      for (const r of rows) {
        const v = normalizePhone((r as any)[column]);
        if (v) out.add(v);
      }
    } catch (err: any) {
      // One missing table must not blind the others, and must not throw —
      // a corroborator that crashes the ingest graph is worse than no
      // corroborator at all.
      console.warn(`[known-customers] ${table} unreadable: ${err?.message || err}`);
    }
  }
  return out;
}

/** Phones the lakehouse can prove belong to real IWCS customers.
 *  Cached; concurrent callers share one load. Never throws. */
export async function knownIwcsPhones(): Promise<Set<string>> {
  const fresh = _cache && (Date.now() - _loadedAt) < TTL_MS;
  if (fresh) return _cache!;
  if (_inFlight) return _inFlight;
  _inFlight = loadKnownPhones()
    .then(s => { _cache = s; _loadedAt = Date.now(); return s; })
    .catch(err => {
      console.error(`[known-customers] load failed, corroboration unavailable: ${err?.message || err}`);
      return _cache ?? new Set<string>();     // stale beats nothing; empty beats a throw
    })
    .finally(() => { _inFlight = null; });
  return _inFlight;
}

/** Does independent evidence say this phone belongs to a real IWCS customer?
 *  `false` means "we have no evidence", NEVER "the customer does not exist". */
export async function phoneHasIwcsHistory(phone: string | null | undefined): Promise<boolean> {
  const p = normalizePhone(phone);
  if (!p) return false;
  return (await knownIwcsPhones()).has(p);
}

/** Test seam: drop the cache so a suite can control the corroboration set. */
export function __resetKnownCustomersCache(seed?: Set<string>): void {
  _cache = seed ?? null;
  _loadedAt = seed ? Date.now() : 0;
  _inFlight = null;
}

export const __lanceDirForTests = () => path.resolve(LANCE_DIR);
