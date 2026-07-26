// Uber-reconciliation chain-of-custody.
//
// One Mongo collection: `uber_reconciliation_events`. Each document is a
// single reconciliation *attempt* — an event in the audit log. Repeated
// runs for the same (locationCode, payPeriodStart) yield N documents with
// attemptNumber 1..N; old attempts are never erased.
//
// Lifecycle:
//   1. `pending` row inserted by audit_pending node (#7) BEFORE any R365
//      mutation. If this insert fails, the graph refuses with
//      `audit_persist_failed_pending` — we never touch R365 unless the
//      attempt is durably recorded (V2 fail-closed pattern).
//   2. `completeUberReconAttempt` updates the same row to `approved` /
//      `refused` / `escalated` with the structured reason code. The
//      caller wraps this in a 3-attempt retry; if all three fail on a
//      successful R365 approve, the graph degrades the outcome to
//      `refused` with `audit_persist_failed_complete` so the platform
//      never claims success it can't prove.
//
// Mirrors `dss_approval_events` shape; kept in a SEPARATE collection so
// the two reconciliation workflows can evolve their schemas independently
// (and so SOX-style queries don't have to filter by workflow type).

import type { Collection } from 'mongodb';
import { randomUUID } from 'crypto';

import { getDb } from '../db/mongo.js';
import { useLance } from '../db/lance.js';
import * as L from './uber-audit-store.lance.js';
import type {
  UberReconEventDoc,
  UberReconInput,
  UberReconReasonCode,
  UberReconOutcome,
  UberReconStatus,
  StoreTriple,
  UberPayout,
  DepositPlan,
  DepositPlanEstimate,
  DepositPlanActual,
  R365BankDepositRef,
} from './uber-commit-types.js';

const COLLECTION = 'uber_reconciliation_events';

export async function uberReconCol(): Promise<Collection<UberReconEventDoc>> {
  return (await getDb()).collection<UberReconEventDoc>(COLLECTION);
}

export async function ensureUberReconIndexes(): Promise<void> {
  if (useLance()) { await L.ensureTable(); return; }
  const col = await uberReconCol();
  await col.createIndex({ locationCode: 1, payPeriodStart: 1, startedAt: 1 });
  await col.createIndex({ triggeredBy:  1, startedAt: -1 });
  await col.createIndex({ status:       1, startedAt: -1 });
  // For the /Diff distribution analytics queried by [[Strict-zero with
  // sanctioned /Diff residual line]] gate #4 — denormalised fields are
  // queryable WITHOUT touching the nested adjustments array.
  await col.createIndex({ locationCode: 1, residualAmount: 1 });
  await col.createIndex({ locationCode: 1, status: 1, startedAt: -1 });
  // Idempotency lookup by Uber's own payout id.
  await col.createIndex({ uberTransactionId: 1 }, { sparse: true });
  console.log(`[uber-audit] Indexes ensured on ${COLLECTION}`);
}

export interface RecordUberReconAttemptInput {
  runId:           string;
  locationCode:    string;
  payPeriodStart:  string;
  payPeriodEnd:    string;
  triple:          StoreTriple | null;
  uberPayout:      UberPayout | null;
  toastInPeriodTotal: number | null;
  plan:            DepositPlan | null;
  source:          UberReconInput['source'];
  user:            UberReconInput['user'];
}

/** Insert a `pending` event. Returns the eventId (= runId). attemptNumber is
 *  1 + count(prior attempts for the same locationCode + payPeriodStart),
 *  counting all statuses — so repeated runs are visible in the audit log. */
export async function recordUberReconAttempt(
  input: RecordUberReconAttemptInput,
): Promise<string> {
  const denorm = denormaliseFromPlanAndPayout(input.plan, input.uberPayout);
  const doc: UberReconEventDoc = {
    _id:                input.runId || randomUUID(),
    attemptNumber:      0,   // set atomically by the backend from the prior count
    locationCode:       input.locationCode,
    payPeriodStart:     input.payPeriodStart,
    payPeriodEnd:       input.payPeriodEnd,
    triple:             input.triple,
    uberPayout:         input.uberPayout,
    toastInPeriodTotal: input.toastInPeriodTotal,
    plan:               input.plan,
    r365Bd:             null,
    source:             input.source,
    triggeredBy:        input.user.userId,
    triggeredByName:    input.user.userName,
    triggeredByEmail:   input.user.userEmail,
    startedAt:          new Date(),
    completedAt:        null,
    status:             'pending',
    outcome:            null,
    reasonCode:         null,
    reason:             null,
    ...denorm,
  };
  return appendEvent(doc);
}

/** Backend-dispatched: set attemptNumber = 1 + prior count for the
 *  (locationCode, payPeriodStart) and insert the pending row atomically. */
async function appendEvent(doc: UberReconEventDoc): Promise<string> {
  if (useLance()) return L.appendEvent(doc);
  const col = await uberReconCol();
  const priorCount = await col.countDocuments({
    locationCode:   doc.locationCode,
    payPeriodStart: doc.payPeriodStart,
  });
  doc.attemptNumber = priorCount + 1;
  await col.insertOne(doc);
  return doc._id;
}

function denormaliseFromPlanAndPayout(
  plan: DepositPlan | null | undefined,
  uberPayout: UberPayout | null | undefined,
): Pick<UberReconEventDoc, 'uberTransactionId' | 'mappedLinesTotal' | 'residualAmount' | 'residualAccountId'> {
  const uberTransactionId = uberPayout?.transactionId ?? null;
  if (!plan) {
    return { uberTransactionId, mappedLinesTotal: null, residualAmount: null, residualAccountId: null };
  }
  // Plan may be Estimate or Actual; both share mappedAdjustments.
  const mappedLinesTotal = round2(plan.mappedAdjustments.reduce((s, r) => s + r.amount, 0));
  // Residual amount + account: from the actual /Diff row if the live phase
  // ran (DepositPlanActual.adjustments[4]), else from the estimate.
  let residualAmount: number | null;
  let residualAccountId: string | null;
  if ('adjustments' in plan && plan.adjustments.length === 5) {
    const diffRow = plan.adjustments[4];
    residualAmount    = diffRow.amount;
    residualAccountId = diffRow.glAccount;
  } else {
    residualAmount    = plan.estimatedDiff;
    residualAccountId = '44500 - Ubereats /Diff';   // canonical; would already be set if plan was actual
  }
  return { uberTransactionId, mappedLinesTotal, residualAmount, residualAccountId };
}
function round2(n: number): number { return Math.round(n * 100) / 100; }

export interface CompleteUberReconAttemptInput {
  status:     Exclude<UberReconStatus, 'pending'>;
  outcome:    UberReconOutcome;
  reasonCode: UberReconReasonCode | null;
  reason:     string | null;
  r365Bd:     R365BankDepositRef | null;
  /** Updated plan if recompute happened mid-run (rare). */
  plan?:      DepositPlan | null;
}

export async function completeUberReconAttempt(
  eventId: string,
  patch:   CompleteUberReconAttemptInput,
): Promise<void> {
  const $set: Partial<UberReconEventDoc> = {
    status:      patch.status,
    outcome:     patch.outcome,
    reasonCode:  patch.reasonCode,
    reason:      patch.reason,
    r365Bd:      patch.r365Bd,
    completedAt: new Date(),
  };
  if (patch.plan !== undefined) {
    $set.plan = patch.plan;
    // Re-denormalise from the final plan so analytics queries see the
    // post-live-/Diff numbers (the pre-write at audit_pending only had
    // the estimate).
    const denorm = denormaliseFromPlanAndPayout(patch.plan, null);
    $set.mappedLinesTotal  = denorm.mappedLinesTotal;
    $set.residualAmount    = denorm.residualAmount;
    $set.residualAccountId = denorm.residualAccountId;
  }
  if (useLance()) return L.patchEvent(eventId, $set);
  const col = await uberReconCol();
  await col.updateOne({ _id: eventId }, { $set });
}

/** Return the signed /Diff residuals from the most recent N completed
 *  runs for a location where the run got past the live-/Diff step
 *  (status ∈ {approved, refused}). Used by `gate_diff_sign_drift` to
 *  detect upstream category-mapping changes — a stable history of
 *  negative /Diff followed by a positive one means something flipped. */
export async function getRecentLocationResiduals(
  locationCode: string,
  limit:        number,
): Promise<number[]> {
  if (useLance()) return L.getRecentLocationResiduals(locationCode, limit);
  const col = await uberReconCol();
  const docs = await col.find(
    { locationCode, residualAmount: { $ne: null }, status: { $in: ['approved', 'refused'] } },
    { projection: { residualAmount: 1, startedAt: 1 }, sort: { startedAt: -1 }, limit },
  ).toArray();
  return docs.map(d => d.residualAmount as number);
}

// ─── Read helpers ───────────────────────────────────────────────────────────

export interface UberReconSearchFilter {
  location?:       string;   // substring, case-insensitive
  status?:         string;
  payPeriodStart?: string;
  dateFrom?:       string;   // ISO — matched against startedAt
  dateTo?:         string;
  limit?:          number;
}

/** Backend-aware search over the Uber recon audit log. Replaces the raw
 *  collection query in the search_uber_reconciliations agent tool. */
export async function searchUberRecon(f: UberReconSearchFilter): Promise<UberReconEventDoc[]> {
  if (useLance()) return L.searchUberRecon(f);
  const col = await uberReconCol();
  const filter: Record<string, unknown> = {};
  if (f.location) filter.locationCode = { $regex: f.location.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  if (f.status)         filter.status         = f.status;
  if (f.payPeriodStart) filter.payPeriodStart = f.payPeriodStart;
  if (f.dateFrom || f.dateTo) {
    const startedAt: Record<string, Date> = {};
    if (f.dateFrom) startedAt.$gte = new Date(f.dateFrom);
    if (f.dateTo)   startedAt.$lte = new Date(f.dateTo);
    filter.startedAt = startedAt;
  }
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 500);
  return col.find(filter, { sort: { startedAt: -1 }, limit }).toArray();
}

export async function getUberReconHistory(
  locationCode:   string,
  payPeriodStart: string,
): Promise<UberReconEventDoc[]> {
  if (useLance()) return L.getUberReconHistory(locationCode, payPeriodStart);
  const col = await uberReconCol();
  return col
    .find({ locationCode, payPeriodStart })
    .sort({ startedAt: 1 })
    .toArray();
}

export async function listRecentUberRecon(limit = 50): Promise<UberReconEventDoc[]> {
  if (useLance()) return L.listRecentUberRecon(limit);
  const col = await uberReconCol();
  return col.find({}).sort({ startedAt: -1 }).limit(limit).toArray();
}

/** /Diff distribution by location — drives the analytics signal that lets us
 *  notice when Uber's category mapping drifts (mean /Diff trending away
 *  from zero is the early-warning indicator). */
export async function uberDiffDistributionByLocation(
  sinceIso: string,
): Promise<Array<{ locationCode: string; n: number; mean: number; max: number }>> {
  if (useLance()) return L.uberDiffDistributionByLocation(sinceIso);
  const col = await uberReconCol();
  return col.aggregate<{ locationCode: string; n: number; mean: number; max: number }>([
    { $match: { status: 'approved', startedAt: { $gte: new Date(sinceIso) }, 'plan.diffAmount': { $exists: true } } },
    {
      $group: {
        _id:  '$locationCode',
        n:    { $sum: 1 },
        mean: { $avg: '$plan.diffAmount' },
        max:  { $max: { $abs: '$plan.diffAmount' } },
      },
    },
    { $project: { _id: 0, locationCode: '$_id', n: 1, mean: 1, max: 1 } },
    { $sort: { max: -1 } },
  ]).toArray();
}
