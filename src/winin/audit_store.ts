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
  RecoverySource,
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
  // Cross-system idempotency key — the format-stable string typed into
  // IWCS Notes for cron reconcile to find. Unique constraint is partial
  // so existing rows without the field aren't rejected.
  await col.createIndex(
    { idempotencyKey: 1 },
    { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } },
  );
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
  /** Cross-system deterministic key — computed via computeIdempotencyKey
   *  from the candidate. Typed into IWCS Notes by the executeDeposit
   *  node so the cron reconciler can match IWCS rows back to ledger
   *  rows. Required for ledger-aware callers; optional for transitional
   *  callers that haven't been updated yet. */
  idempotencyKey?:  string;
}

/** Open a fresh 'pending' deposit event for this candidate and return its id
 *  (used by completeDepositAttempt to close it out).
 *
 *  IDEMPOTENT by (source, transaction_ref) — one row per deposit, `attemptNumber`
 *  counts retries. This is the shape BOTH unique indexes enforce (source+
 *  transaction_ref AND the partial-unique idempotencyKey), so a plain insert on
 *  the 2nd attempt E11000'd and froze every safe-retry deposit (customer_not_found
 *  etc.) — proven 2026-07-22. We therefore UPSERT: first attempt inserts
 *  (attemptNumber=1); a retry resets the SAME row to a clean pending state and
 *  bumps attemptNumber. Terminal fields from the prior failed attempt are cleared
 *  so completeDepositAttempt writes onto a fresh slate. recoverOpenAttempts has
 *  already gated that retrying is safe (no IWCS write happened) before we get here. */
export async function recordDepositAttempt(input: RecordDepositInput): Promise<string> {
  const col = await wininDepositsCol();
  const result = await col.findOneAndUpdate(
    { source: input.source, transaction_ref: input.transaction_ref },
    {
      // Stable identity — set once, never overwritten by a retry.
      $setOnInsert: {
        _id:              randomUUID(),
        raw_email_id:     input.raw_email_id,
        customer_phone:   input.customer_phone,
        amount_cents:     input.amount_cents,
      },
      // Fresh attempt: (re)set the mutable/attempt fields and CLEAR any terminal
      // state left by a prior failed attempt.
      $set: {
        startedAt:            new Date(),
        completedAt:          null,
        idempotencyKey:       input.idempotencyKey,
        customer_name_email:  input.customer_name_email,
        customer_name_iwcs:   undefined,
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
      },
      // 1 on first insert; +1 on each retry.
      $inc: { attemptNumber: 1 },
    },
    { upsert: true, returnDocument: 'after' },
  );
  if (!result?._id) {
    throw new Error(
      `recordDepositAttempt: upsert returned no document for ` +
      `(${input.source}, ${input.transaction_ref})`,
    );
  }
  return result._id;
}

/** ATOMIC CLAIM for the pre-write race — the CHECK phase of the deposit flow.
 *  recordDepositAttempt's unconditional upsert never conflicts, so two runners
 *  racing the same deposit BOTH "succeed" and BOTH post → a double. claimDeposit-
 *  Attempt instead claims (source, transaction_ref) ONLY when the row is absent,
 *  terminal (a safe retry recoverOpenAttempts already vetted), or a STALE pending
 *  (a crashed prior run). A FRESH 'pending' row means another runner is actively
 *  driving this deposit RIGHT NOW: the conditional filter then fails to match,
 *  the upsert attempts an insert, and the unique (source, transaction_ref) index
 *  rejects it (E11000) → claimed=false → the caller aborts without posting.
 *  Winner posts; loser exits. This is a check-and-set, not a read-then-write. */
const CLAIM_STALE_MS = Number(process.env.WININ_CLAIM_STALE_MS ?? 10 * 60_000);

export async function claimDepositAttempt(
  input: RecordDepositInput,
): Promise<{ claimed: boolean; id?: string }> {
  const col = await wininDepositsCol();
  const staleBefore = new Date(Date.now() - CLAIM_STALE_MS);
  try {
    const result = await col.findOneAndUpdate(
      {
        source:          input.source,
        transaction_ref: input.transaction_ref,
        // Claimable when NOT an actively-in-flight attempt: not pending, or a
        // pending old enough that the prior runner must have crashed.
        $or: [{ status: { $ne: 'pending' } }, { startedAt: { $lt: staleBefore } }],
      },
      {
        $setOnInsert: {
          _id:            randomUUID(),
          raw_email_id:   input.raw_email_id,
          customer_phone: input.customer_phone,
          amount_cents:   input.amount_cents,
        },
        $set: {
          startedAt:            new Date(),
          completedAt:          null,
          idempotencyKey:       input.idempotencyKey,
          customer_name_email:  input.customer_name_email,
          customer_name_iwcs:   undefined,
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
        },
        $inc: { attemptNumber: 1 },
      },
      { upsert: true, returnDocument: 'after' },
    );
    return { claimed: true, id: result?._id ?? undefined };
  } catch (err: any) {
    // Duplicate key on the unique (source, transaction_ref) index → a fresh
    // 'pending' row already exists → another runner holds the claim.
    if (err?.code === 11000 || /E11000/.test(String(err?.message ?? ''))) {
      return { claimed: false };
    }
    throw err;
  }
}

/** Look up a single ledger row by its idempotency key. Used by the
 *  recovery node (deposit-graph.ts) to detect "is there already a
 *  pending attempt for this candidate, and if so what's its state?".
 *  Returns null if no row exists. */
export async function findEventByIdempotencyKey(
  key: string,
): Promise<WininDepositEventDoc | null> {
  const col = await wininDepositsCol();
  return col.findOne({ idempotencyKey: key });
}

export interface CompleteDepositPayload {
  customer_name_iwcs?: string;
  ledgerRef?:          string | null;
  balanceBefore?:      number | null;
  balanceAfter?:       number | null;
  screenshotUri?:      string | null;
  /** The literal Note string the bot typed into IWCS at submit time.
   *  Persisted so the reconcile cron can match IWCS-side notes by
   *  substring without needing to recompute. */
  iwcsNoteTyped?:      string;
  /** Provenance — defaults to 'in_flight' for happy-path completions.
   *  Recovery + reconcile flows set it to their respective values. */
  recoverySource?:     RecoverySource;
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
  if (payload.iwcsNoteTyped      !== undefined) $set.iwcsNoteTyped      = payload.iwcsNoteTyped;
  if (payload.recoverySource     !== undefined) $set.recoverySource     = payload.recoverySource;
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

// ─── Mitigation 2 — per-customer Mongo lock ────────────────────────────────
//
// Two concurrent graphs for the same customer_phone could both:
//   1. Read balanceBefore = $0
//   2. Submit a $4 top-up
//   3. Read balanceAfter — one sees $4, the other sees $8
//   4. Compute delta — one passes ($4-$0=$4), the other fails ($8-$0=$8)
// Result: the customer is credited $8 but one of the graphs reports
// balance_drift, the operator chases a phantom variance, and the audit
// log shows two saved rows + one failed. Wrong customer outcome.
//
// Mitigation: each graph run acquires a unique-key lock on the customer
// phone BEFORE proceeding past recordAuditPending. Mongo's unique _id
// constraint enforces mutual exclusion atomically. The second graph
// receives the duplicate-key error, refuses with `concurrent_customer_run`,
// and the queue retries later when the first run releases.
//
// TTL safety: if a graph crashes without releasing, the lock document
// auto-expires after `expiresAt`, so the customer isn't permanently
// blocked.

interface WininCustomerLockDoc {
  _id:         string;     // = customer_phone
  acquiredBy:  string;     // graph run id (auditEventId or uuid)
  acquiredAt:  Date;
  expiresAt:   Date;       // TTL — Mongo auto-deletes
}

const LOCK_COLLECTION = 'winin_customer_locks';

async function locksCol(): Promise<Collection<WininCustomerLockDoc>> {
  return (await getDb()).collection<WininCustomerLockDoc>(LOCK_COLLECTION);
}

export async function ensureWininLockIndexes(): Promise<void> {
  const col = await locksCol();
  // TTL index — Mongo deletes documents where expiresAt < now. The
  // single index is sufficient: _id is already unique by default and
  // provides the mutual-exclusion semantics.
  await col.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  console.log(`[winin-audit] Indexes ensured on ${LOCK_COLLECTION}`);
}

/** Attempt to acquire the per-customer lock. Returns true on success,
 *  false if another graph holds it. Atomic via the unique _id constraint —
 *  two concurrent acquireCustomerLock calls cannot both return true. */
export async function acquireCustomerLock(
  customerPhone: string,
  runId:         string,
  ttlMs:         number = 300_000,    // 5 minutes default
): Promise<boolean> {
  const col = await locksCol();
  const now = Date.now();
  const doc: WininCustomerLockDoc = {
    _id:        customerPhone,
    acquiredBy: runId,
    acquiredAt: new Date(now),
    expiresAt:  new Date(now + ttlMs),
  };
  try {
    await col.insertOne(doc);
    return true;
  } catch (err: any) {
    // 11000 = duplicate key. Any other error is a real Mongo problem —
    // surface it so we fail loudly rather than silently mis-acquire.
    if (err?.code === 11000) return false;
    throw err;
  }
}

/**
 * Acquire-or-confirm: idempotent variant of acquireCustomerLock that
 * distinguishes "I just acquired it" from "I already had it" from
 * "someone else has it." Used by the deposit-graph's Pattern A retry
 * wrapper: if the first acquire succeeded server-side but the response
 * was lost on the network, the retry sees the dup-key error AND can
 * recognize that the existing lock is its own (matching runId), so it
 * returns 'already-mine' instead of declaring contention.
 *
 * Returns:
 *   'acquired'     — newly inserted; this graph now owns the lock
 *   'already-mine' — lock already held by this same runId (retry case)
 *   'contended'    — lock held by a different runId
 */
export async function acquireOrConfirmOwnership(
  customerPhone: string,
  runId:         string,
  ttlMs:         number = 300_000,
): Promise<'acquired' | 'already-mine' | 'contended'> {
  const col = await locksCol();
  const now = Date.now();
  try {
    await col.insertOne({
      _id:        customerPhone,
      acquiredBy: runId,
      acquiredAt: new Date(now),
      expiresAt:  new Date(now + ttlMs),
    });
    return 'acquired';
  } catch (err: any) {
    if (err?.code !== 11000) throw err;   // real Mongo error — let it bubble
    // Dup-key. Read back the existing lock and check if it's ours.
    const existing = await col.findOne({ _id: customerPhone });
    if (existing?.acquiredBy === runId) return 'already-mine';
    return 'contended';
  }
}

/** Release the lock IFF the holder matches the given runId. Prevents a
 *  late-cleanup from a previous run releasing a fresh acquisition.
 *  Idempotent — calling release on a missing lock is a no-op. */
export async function releaseCustomerLock(
  customerPhone: string,
  runId:         string,
): Promise<void> {
  const col = await locksCol();
  await col.deleteOne({ _id: customerPhone, acquiredBy: runId });
}
