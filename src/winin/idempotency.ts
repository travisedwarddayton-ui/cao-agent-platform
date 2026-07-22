// Component D — idempotency gate.
//
// Dedup key is `(source, transaction_ref)` — NOT message_id alone
// (architecture.md §3.D: "ATH-Móvil could resend an email and we'd
// double-credit"). The Mongo unique index in audit_store.ensureWinin-
// DepositIndexes enforces this at the storage layer so even a race
// between two concurrent inbox listeners cannot produce a duplicate
// IWCS credit.
//
// Behavior:
//   - seen (any prior status) → ack-and-drop; return the prior outcome
//     so callers can echo it without re-processing
//   - unseen → forward (caller proceeds to the queue / graph)

import { createHash } from 'crypto';
import { getDepositHistory } from './audit_store.js';
import type { DepositCandidate, WininDepositEventDoc, DepositSource } from './types.js';

// ─── Cross-system idempotency key ──────────────────────────────────────────
//
// The existing (source, transaction_ref) dedup gate is sufficient for
// "don't reprocess the same email twice" inside our system. It does NOT
// help with the durability case where the sidecar's /deposit call was
// dispatched and the response was lost (container restart, network
// blip): we don't know whether IWCS wrote the deposit or not.
//
// Solution: an idempotency key that is
//   (a) deterministic from the candidate inputs (so repeated graph runs
//       compute the same key without external state),
//   (b) collision-free across our deposit volume (16^12 ≈ 2.8×10^14
//       hash space — birthday bound at ~16M deposits before a 1%
//       collision risk),
//   (c) typable into the IWCS Note / external_ref field, so the cron
//       reconciler can find an IWCS row from the operator's activity
//       log and match it back to OUR ledger row.
//
// Format: `WININ-yyyymmdd-h12`
//   yyyymmdd  human-grep prefix matching email receipt date (UTC)
//   h12       first 12 hex chars of sha256(source|ref|amount|phone)
//
// Stability: the same DepositCandidate always produces the same key.
// Two different emails for the same payment (e.g. ATH-Móvil resends)
// produce the same key — exactly the dedup property we want.

const IDEMPOTENCY_KEY_PREFIX = 'WININ';

// ─── Resend-stable payment identity (ATH) ───────────────────────────────────
//
// THE KEYSTONE BUG (G3): today mapDocToCandidate sets transaction_ref =
// doc.emailId (the Gmail message-id). That id changes on every RESEND of the
// same ATH payment, so the audit index (source, transaction_ref) AND the
// idempotency key both change on a resend — the exact "ATH resends → we
// double-credit" case the dedup gate was built to stop (architecture.md §3.D).
//
// The fix is an identity that is STABLE across resends of one payment yet
// DISTINCT across separate payments. The ATH email carries no reference
// number, but its "*Fecha:*" is precise to the second and identical across
// resends (parser.extractAthTimestamp → athTimestamp), whereas the Gmail id is
// not. So (phone, amount, athTimestamp) IS the payment's identity. We fold all
// three into the ref (not the timestamp alone) so the audit index cannot
// collide two DIFFERENT customers who happen to pay in the same second.
//
// NOT YET wired into the live transaction_ref/key: cutting over is a money
// MIGRATION — a deposit already recorded under an emailId-ref (or posted with
// an old-hash key) would, on re-run, miss the lookup and DOUBLE-POST. The
// cutover therefore requires a dual-lookup (recognise both the legacy emailId
// ref and this payment ref) so in-flight deposits stay deduped across the
// boundary. This function is the tested building block that cutover will use.

/**
 * Resend-stable payment ref for an ATH deposit, or null when the payment
 * timestamp is absent (non-ATH source, or an unparseable/legacy body) — in
 * which case callers fall back to the per-email ref (today's behavior).
 *
 * Stable across resends of one payment (same phone+amount+athTimestamp →
 * identical ref); distinct across separate payments (any field differs → a
 * different ref).
 */
export function athPaymentRef(input: {
  source:         DepositSource;
  customer_phone: string;
  amount_cents:   number;
  athTimestamp?:  string;
}): string | null {
  if (!input.athTimestamp) return null;
  // Only ATH payments carry a Fecha; guard the source so a future source that
  // also populated athTimestamp can't silently borrow ATH's identity scheme.
  if (!/ath/i.test(input.source)) return null;
  const phone = input.customer_phone.replace(/\D/g, '');
  return `ATH-${phone}-${input.amount_cents}-${input.athTimestamp}`;
}

/**
 * Compute the deterministic idempotency key for a deposit attempt.
 *
 * Identity tuple: (source, transaction_ref, amount_cents, customer_phone).
 * The four together are what uniquely identifies a real-world payment;
 * any of them differing implies a different deposit.
 *
 * The `received_at` is used ONLY for the human-readable date prefix.
 * It is NOT part of the hash — two emails for the same payment (e.g.
 * resends) compute the same key even if their received_at timestamps
 * differ by a day.
 */
export function computeIdempotencyKey(input: {
  source:          DepositSource;
  transaction_ref: string;
  amount_cents:    number;
  customer_phone:  string;
  received_at:     Date;
}): string {
  // Date prefix — UTC yyyymmdd. Operators reading IWCS Notes see when
  // the deposit was *received* upstream, not when the bot got around
  // to executing it. This survives resends because the FIRST observed
  // received_at is what populates the candidate.
  const d = input.received_at;
  const yyyymmdd =
    `${d.getUTCFullYear()}` +
    `${String(d.getUTCMonth() + 1).padStart(2, '0')}` +
    `${String(d.getUTCDate()).padStart(2, '0')}`;

  // Hash the identity tuple. Use pipe as separator so an embedded `|`
  // in a field (extremely unlikely but possible in raw refs) doesn't
  // produce a collision with a neighbouring field's prefix.
  const hash = createHash('sha256')
    .update(input.source).update('|')
    .update(input.transaction_ref).update('|')
    .update(String(input.amount_cents)).update('|')
    .update(input.customer_phone)
    .digest('hex')
    .slice(0, 12);

  return `${IDEMPOTENCY_KEY_PREFIX}-${yyyymmdd}-${hash}`;
}

/**
 * Type guard / format validator. Useful when reading values back from
 * IWCS Notes (where Carlos could have typed anything) and verifying
 * they came from our system.
 */
export function isIdempotencyKey(s: string): boolean {
  return /^WININ-\d{8}-[0-9a-f]{12}$/.test(s);
}

/**
 * Compose an IWCS Note string that combines the human-readable canonical
 * reason with the machine-grepable idempotency key in `[brackets]`.
 *
 * Examples:
 *   formatNoteWithIdempotencyKey('ATH Movil 4/22/2026 821am Devo',
 *                                'WININ-20260514-abc123def456')
 *     → 'ATH Movil 4/22/2026 821am Devo [WININ-20260514-abc123def456]'
 *
 *   formatNoteWithIdempotencyKey(null, 'WININ-20260514-abc123def456')
 *     → '[WININ-20260514-abc123def456]'
 *
 * Idempotent — if the note already contains the bracketed key, returns
 * the input unchanged. Lets us safely re-compose on retry without
 * accumulating `[key][key][key]` tails.
 */
export function formatNoteWithIdempotencyKey(
  reasonNote:     string | null,
  idempotencyKey: string,
): string {
  const tag = `[${idempotencyKey}]`;
  if (reasonNote && reasonNote.includes(tag)) {
    return reasonNote;
  }
  const reason = (reasonNote ?? '').trim();
  return reason ? `${reason} ${tag}` : tag;
}

/**
 * Extract a WININ-... idempotency key from an IWCS Note string. Returns
 * null if no canonical key is found. Used by the reconcile cron
 * (Phase D) to match an IWCS row back to a ledger row.
 */
export function extractIdempotencyKey(note: string): string | null {
  const m = note.match(/\bWININ-\d{8}-[0-9a-f]{12}\b/);
  return m ? m[0] : null;
}

export interface IdempotencyDecision {
  /** True if this is a new candidate that should be forwarded. */
  forward: boolean;
  /** When forward=false, the prior event row that already covered this
   *  (source, transaction_ref). Includes the terminal status so the
   *  caller can return the same verdict to whoever asked. */
  priorEvent: WininDepositEventDoc | null;
  /** Human-readable explanation for logs / operator console. */
  reason: string;
}

/** Check whether this candidate has been seen before. Reads the audit
 *  collection — the source of truth for "has IWCS been touched for
 *  this (source, ref)". Concurrent writes are prevented by the unique
 *  Mongo index on (source, transaction_ref) created by
 *  ensureWininDepositIndexes(). */
export async function checkIdempotency(candidate: DepositCandidate): Promise<IdempotencyDecision> {
  const history = await getDepositHistory(candidate.source, candidate.transaction_ref);

  if (history.length === 0) {
    return {
      forward:    true,
      priorEvent: null,
      reason:     `new candidate (source=${candidate.source}, ref=${candidate.transaction_ref})`,
    };
  }

  // Prefer the latest terminal event as the cached outcome. If all
  // prior attempts are still 'pending' (graph crashed mid-flight), we
  // still ack-drop and surface that — the operator console will pick
  // up the stuck pending via findStuckPending and decide whether to
  // requeue.
  const latest = history[history.length - 1];
  return {
    forward:    false,
    priorEvent: latest,
    reason:     `already processed: prior attempt #${latest.attemptNumber} at ${latest.startedAt.toISOString()} (status=${latest.status}${latest.ledgerRef ? `, ledgerRef=${latest.ledgerRef}` : ''})`,
  };
}
