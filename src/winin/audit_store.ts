// Winin deposit chain-of-custody.
//
// One Mongo collection: `winin_deposit_events`. Each document is one
// attempt — never mutated to erase prior history. If a deposit is
// re-tried (e.g. same email re-processed after a queue hiccup that
// somehow bypassed idempotency), you get two documents with
// attemptNumber 1 and 2.
//
// Lifecycle of one document:
//   1. Pre-write at status='pending' before the IWCS driver does
//      anything (graph node `recordAuditPending`). Captures what,
//      who, when, with what amount, from which source.
//   2. After the graph reaches a terminal node, completeDepositAttempt
//      flips status to 'saved' or 'failed' with structured reasonCode
//      (V1 pattern from CAO 4cba771) and any artifacts captured along
//      the way (ledgerRef, balanceBefore/After, screenshotUri).
//
// Why pre-then-update vs only writing on completion:
//   - If the IWCS driver crashes hard or the container OOMs mid-flow,
//     the pending row is still in Mongo so we can audit "this was
//     attempted and abandoned" instead of silently losing the attempt.
//   - This matches `dss_approval_events` semantics in CAO.
//
// Strict-zero reconciliation contract (architecture.md §I):
//   count(audit.status='saved' for date)
//   == count(IWCS top-ups with operatorMemo=<bot nickname> on date)
//   Any drift = stop the line.

import type { Collection } from 'mongodb';
import { randomUUID } from 'crypto';
import { getDb } from '../db/mongo.js';
import type {
  WininDepositEventDoc,
  WininAuditStatus,
  DepositSource,
} from './types.js';

const COLLECTION = 'winin_deposit_events';

export async function wininDepositsCol(): Promise<Collection<WininDepositEventDoc>> {
  return (await getDb()).collection<WininDepositEventDoc>(COLLECTION);
}

export async function ensureWininDepositIndexes(): Promise<void> {
  const col = await wininDepositsCol();
  // Idempotency lookup — (source, transaction_ref) is the dedup key
  // (architecture.md §3.D: "never message_id alone, because the source
  // could resend"). Unique constraint enforced at the Mongo level so a
  // race between the idempotency gate and the queue cannot duplicate.
  await col.createIndex({ source: 1, transaction_ref: 1 }, { unique: true });
  // Per-customer history — answers "what deposits did this phone get this week".
  await col.createIndex({ customer_phone: 1, startedAt: -1 });
  // Per-operator (bot) audit — answers "what did the bot credit this hour".
  await col.createIndex({ approvedBy: 1, startedAt: -1 });
  // Recent activity feed for the operator console.
  await col.createIndex({ startedAt: -1 });
  // Status filter — find pending stragglers, find failures to investigate.
  await col.createIndex({ status: 1, startedAt: -1 });
  console.log(`[winin-audit] Indexes ensured on ${COLLECTION}`);
}

export interface RecordDepositInput {
  transaction_ref:  string;
  source:           DepositSource;
  raw_email_id:     string;
  customer_phone:   string;
  customer_name_email: string;
  amount_cents:     number;
  approvedBy:       string;
  approvedByName:   string;
  approvedByEmail:  string;
  operatorMemo:     string;
}

/** Insert a 'pending' deposit event. Returns the event id (used by
 *  completeDepositAttempt to close it out). Computes attemptNumber as
 *  `1 + count(prior events for the same (source, transaction_ref))`. */
export async function recordDepositAttempt(input: RecordDepositInput): Promise<string> {
  const col = await wininDepositsCol();
  const priorCount = await col.countDocuments({
    source:          input.source,
    transaction_ref: input.transaction_ref,
  });
  const doc: WininDepositEventDoc = {
    _id:                  randomUUID(),
    startedAt:            new Date(),
    completedAt:          null,
    transaction_ref:      input.transaction_ref,
    source:               input.source,
    raw_email_id:         input.raw_email_id,
    customer_phone:       input.customer_phone,
    customer_name_email:  input.customer_name_email,
    customer_name_iwcs:   undefined,
    amount_cents:         input.amount_cents,
    approvedBy:           input.approvedBy,
    approvedByName:       input.approvedByName,
    approvedByEmail:      input.approvedByEmail,
    operatorMemo:         input.operatorMemo,
    status:               'pending',
    reasonCode:           null,
    errorMessage:         null,
    ledgerRef:            null,
    balanceBefore:        null,
    balanceAfter:         null,
    screenshotUri:        null,
    attemptNumber:        priorCount + 1,
  };
  await col.insertOne(doc);
  return doc._id;
}

export interface CompleteDepositPayload {
  customer_name_iwcs?: string;
  ledgerRef?:          string | null;
  balanceBefore?:      number | null;
  balanceAfter?:       number | null;
  screenshotUri?:      string | null;
}

/** Flip a pending event to its terminal state. Same V1 (reasonCode
 *  persisted as a queryable structured code) and V2 (caller must
 *  handle retry / failure semantics) shape we shipped for CAO today.
 *
 *  The graph's completeAudit node wraps this with the 3-retry +
 *  escalate-to-`audit_persist_failed` pattern from CAO 4cba771. */
export async function completeDepositAttempt(
  eventId:      string,
  status:       Exclude<WininAuditStatus, 'pending'>,
  reasonCode:   string | null,
  errorMessage: string | null,
  payload:      CompleteDepositPayload = {},
): Promise<void> {
  const col = await wininDepositsCol();
  const $set: Partial<WininDepositEventDoc> = {
    status,
    reasonCode,
    errorMessage,
    completedAt: new Date(),
  };
  if (payload.customer_name_iwcs !== undefined) $set.customer_name_iwcs = payload.customer_name_iwcs;
  if (payload.ledgerRef          !== undefined) $set.ledgerRef          = payload.ledgerRef;
  if (payload.balanceBefore      !== undefined) $set.balanceBefore      = payload.balanceBefore;
  if (payload.balanceAfter       !== undefined) $set.balanceAfter       = payload.balanceAfter;
  if (payload.screenshotUri      !== undefined) $set.screenshotUri      = payload.screenshotUri;
  await col.updateOne({ _id: eventId }, { $set });
}

// ─── Read helpers ──────────────────────────────────────────────────────────

/** History for one (source, transaction_ref) pair — used by the
 *  idempotency gate to return a cached outcome on dedup. */
export async function getDepositHistory(
  source:           DepositSource,
  transaction_ref:  string,
): Promise<WininDepositEventDoc[]> {
  const col = await wininDepositsCol();
  return col.find({ source, transaction_ref }).sort({ startedAt: 1 }).toArray();
}

/** Recent activity feed for the operator console. */
export async function listRecentDeposits(limit = 50): Promise<WininDepositEventDoc[]> {
  const col = await wininDepositsCol();
  return col.find({}).sort({ startedAt: -1 }).limit(limit).toArray();
}

/** Operator console "what's stuck" view — pending rows older than 5 min. */
export async function findStuckPending(olderThanMs = 5 * 60_000): Promise<WininDepositEventDoc[]> {
  const col = await wininDepositsCol();
  const cutoff = new Date(Date.now() - olderThanMs);
  return col.find({ status: 'pending', startedAt: { $lt: cutoff } }).sort({ startedAt: 1 }).toArray();
}
