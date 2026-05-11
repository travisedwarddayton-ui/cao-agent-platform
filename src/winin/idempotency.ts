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

import { getDepositHistory } from './audit_store.js';
import type { DepositCandidate, WininDepositEventDoc } from './types.js';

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
