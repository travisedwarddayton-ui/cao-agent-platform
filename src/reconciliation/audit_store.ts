// DSS approval chain-of-custody.
//
// One Mongo collection: `dss_approval_events`. Each document is a single
// approval *attempt* — an event in the audit log, never updated in a way
// that erases the prior record. If Carlos clicks Approve on Kendall twice
// for the same date, you get two documents (with attemptNumber 1 and 2).
//
// Lifecycle of a single event document:
//   1. Pre-write at status='pending' before Playwright launches. Captures
//      who, what, when, with what deposit amount, from which UI path.
//   2. After Playwright completes (success or failure), update the same
//      document — status flips to 'saved' or 'failed', errorMessage filled
//      on failure, completedAt stamped. This is the only mutation; the
//      original "who/when started" fields are immutable.
//
// Why pre-then-update vs only writing on completion:
//   - If Playwright crashes hard or the container OOMs mid-run, the
//     pending row is still in Mongo so we can audit "this was attempted
//     and abandoned" instead of silently losing the attempt.
//
// Why a single global collection (not per-bakery):
//   - This is a cross-cutting audit log. Common queries are "what did
//     user X approve this week" or "show me all repeat approvals chain-
//     wide" — both want a single scan, not a 15-collection fan-out.
//   - Audit logs are a SOX-style concern: one log, one retention policy,
//     one place security can monitor.

import type { Collection } from 'mongodb';
import { randomUUID } from 'crypto';
import { getDb } from '../db/mongo.js';
import { useLance } from '../db/lance.js';
import * as L from './audit_store.lance.js';

export type DSSApprovalStatus = 'pending' | 'saved' | 'failed';
export type DSSApprovalSource = 'bulk' | 'per-row';

export interface DSSApprovalEventDoc {
  /** UUID — same (date, location) can have N events; this is per-attempt unique. */
  _id:              string;

  /** ISO YYYY-MM-DD — the R365 DSS target date being approved. */
  date:             string;
  location:         string;

  /** When the approve API received the request (server clock). */
  startedAt:        Date;
  /** When the Playwright flow finished. Null while pending. */
  completedAt:      Date | null;

  /** Who clicked Approve. Captured from req.session.user. */
  approvedBy:       string;          // userId
  approvedByName:   string;
  approvedByEmail:  string;

  /** UI path: a single-row button ("per-row") vs the "Approve all clean" button ("bulk"). */
  source:           DSSApprovalSource;
  /** Groups events that came from the same bulk request — null for per-row. */
  bulkBatchId:      string | null;
  /** How many locations were in the bulk submit (1 for per-row). */
  bulkBatchSize:    number;

  /** Deposit amount typed into R365's Deposit field by the agent. Null when not supplied. */
  depositAmount:    number | null;

  /** 1 for first attempt for (date, location); 2+ for repeats (any prior status). */
  attemptNumber:    number;

  status:           DSSApprovalStatus;
  /** Structured taxonomy code matching the GateReasonCode/CommitFailReason
   *  union. Always written on completion — `'saved'` on success, a specific
   *  failure code (e.g. `'expected_cash_disagreement'`,
   *  `'phantom_shortage_unapproved'`, `'audit_persist_failed'`) on failure.
   *  Null while status='pending'. This is the queryable handle for
   *  operational dashboards; `errorMessage` is the human-readable detail. */
  reasonCode:       string | null;
  /** When status='failed', the message from the vision-agent's last step. */
  errorMessage:     string | null;
}

const COLLECTION = 'dss_approval_events';

export async function dssApprovalsCol(): Promise<Collection<DSSApprovalEventDoc>> {
  return (await getDb()).collection<DSSApprovalEventDoc>(COLLECTION);
}

export async function ensureDSSApprovalsIndexes(): Promise<void> {
  if (useLance()) { await L.ensureTable(); return; }
  const col = await dssApprovalsCol();
  // Per-(date, location) repeat counts + idempotency lookups.
  await col.createIndex({ date: 1, location: 1, startedAt: 1 });
  // Per-user audit trail — "what did Carlos approve this week".
  await col.createIndex({ approvedBy: 1, startedAt: -1 });
  // Recent activity feed.
  await col.createIndex({ startedAt: -1 });
  // Status filter (find pending stragglers, find failures to investigate).
  await col.createIndex({ status: 1, startedAt: -1 });
  // Group bulk batch members.
  await col.createIndex({ bulkBatchId: 1 });
  console.log(`[dss-audit] Indexes ensured on ${COLLECTION}`);
}

export interface RecordAttemptInput {
  date:             string;
  location:         string;
  approvedBy:       string;
  approvedByName:   string;
  approvedByEmail:  string;
  source:           DSSApprovalSource;
  bulkBatchId:      string | null;
  bulkBatchSize:    number;
  depositAmount:    number | null;
}

/** Insert a 'pending' event. Returns the event id. Computes `attemptNumber`
 *  as `1 + count(prior events for the same date+location)` — counts ALL
 *  prior attempts regardless of status, which is what the user wants:
 *  "if it was done twice, we know." */
export async function recordApprovalAttempt(input: RecordAttemptInput): Promise<string> {
  const doc: DSSApprovalEventDoc = {
    _id:              randomUUID(),
    date:             input.date,
    location:         input.location,
    startedAt:        new Date(),
    completedAt:      null,
    approvedBy:       input.approvedBy,
    approvedByName:   input.approvedByName,
    approvedByEmail:  input.approvedByEmail,
    source:           input.source,
    bulkBatchId:      input.bulkBatchId,
    bulkBatchSize:    input.bulkBatchSize,
    depositAmount:    input.depositAmount,
    attemptNumber:    0,   // set atomically by the backend from the prior count
    status:           'pending',
    reasonCode:       null,
    errorMessage:     null,
  };
  return appendAttempt(doc);
}

/** Backend-dispatched: atomically set attemptNumber = 1 + prior count for the
 *  (date, location) and insert the pending row. */
async function appendAttempt(doc: DSSApprovalEventDoc): Promise<string> {
  if (useLance()) return L.appendAttempt(doc);
  const col = await dssApprovalsCol();
  const priorCount = await col.countDocuments({ date: doc.date, location: doc.location });
  doc.attemptNumber = priorCount + 1;
  await col.insertOne(doc);
  return doc._id;
}

export async function completeApprovalAttempt(
  eventId:      string,
  status:       Exclude<DSSApprovalStatus, 'pending'>,
  reasonCode:   string | null,
  errorMessage: string | null,
): Promise<void> {
  if (useLance()) return L.completeAttempt(eventId, { status, reasonCode, errorMessage, completedAt: new Date() });
  const col = await dssApprovalsCol();
  await col.updateOne(
    { _id: eventId },
    { $set: { status, reasonCode, errorMessage, completedAt: new Date() } },
  );
}

export interface ApprovalFreshness {
  lastRunAt:     string | null;
  lastRunStatus: string | null;
  pendingCount:  number;
  failed24h:     number;
}

/** Dashboard freshness stats for the DSS approval log. */
export async function getApprovalFreshness(): Promise<ApprovalFreshness> {
  if (useLance()) return L.getFreshness();
  const col = await dssApprovalsCol();
  const last = await col.findOne<DSSApprovalEventDoc>({}, { sort: { startedAt: -1 } });
  const pendingCount = await col.countDocuments({ status: 'pending' });
  const since24h = new Date(Date.now() - 24 * 3600_000);
  const failed24h = await col.countDocuments({ status: 'failed', startedAt: { $gte: since24h } });
  return {
    lastRunAt:     last?.startedAt ? new Date(last.startedAt).toISOString() : null,
    lastRunStatus: last?.status ?? null,
    pendingCount,
    failed24h,
  };
}

// ─── Read helpers (used by future audit views / agent tools) ────────────────

/** Return the full attempt history for a single (date, location), oldest first. */
export async function getApprovalHistory(date: string, location: string): Promise<DSSApprovalEventDoc[]> {
  if (useLance()) return L.getHistory(date, location);
  const col = await dssApprovalsCol();
  return col.find({ date, location }).sort({ startedAt: 1 }).toArray();
}

/** Recent approval activity across the chain — for an audit view or agent. */
export async function listRecentApprovals(limit = 50): Promise<DSSApprovalEventDoc[]> {
  if (useLance()) return L.listRecent(limit);
  const col = await dssApprovalsCol();
  return col.find({}).sort({ startedAt: -1 }).limit(limit).toArray();
}

/** Repeat-approval finder: any (date, location) with > 1 attempt — surfaces
 *  the cases the user explicitly cares about ("done twice"). */
export async function findRepeatApprovals(): Promise<Array<{ date: string; location: string; attempts: number }>> {
  if (useLance()) return L.findRepeats();
  const col = await dssApprovalsCol();
  return col.aggregate<{ date: string; location: string; attempts: number }>([
    { $group: { _id: { date: '$date', location: '$location' }, attempts: { $sum: 1 } } },
    { $match: { attempts: { $gt: 1 } } },
    { $project: { _id: 0, date: '$_id.date', location: '$_id.location', attempts: 1 } },
    { $sort: { attempts: -1 } },
  ]).toArray();
}
