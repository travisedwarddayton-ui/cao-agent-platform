// R365 login audit collection — separate from uber/dss audits per Travis
// directive 2026-05-17. Captures every login attempt the R365LoginGraph
// makes, including the per-attempt page state and recovery cycles.
//
// Schema:
//   _id            — audit event id (Mongo ObjectId-as-string)
//   runId          — caller's runId (correlates to commit/scan graph runs)
//   locationCode   — R365 location the parent flow is targeting
//   startedAt      — when the graph began
//   completedAt    — set when the graph reaches `complete_login_audit`
//   status         — 'pending' | 'success' | 'failed'
//   attempts       — final attempt count (1 or 2 with the refresh-and-retry policy)
//   detectedUi     — what `detect_login_ui` classified the served page as
//   finalUrl       — page.url() at the time of audit completion
//   visionSteps    — number of vision-agent steps consumed across attempts
//   reasonCode     — structured reason for failure (matches LoginFailReason)
//   reason         — human-readable detail
//   pageStateAtFail — captured DOM snapshot for diagnostics (inputs, forms, title)

import type { Collection } from 'mongodb';
import { ObjectId } from 'mongodb';

import { getDb } from '../db/mongo.js';

export type LoginAuditStatus = 'pending' | 'success' | 'failed';

export interface LoginAuditDoc {
  _id?:            ObjectId;
  runId:           string;
  locationCode:    string;
  startedAt:       Date;
  completedAt?:    Date | null;
  status:          LoginAuditStatus;
  attempts:        number;
  detectedUi?:     string | null;
  finalUrl?:       string;
  reasonCode?:     string | null;
  reason?:         string | null;
  visionSteps?:    number;
  pageStateAtFail?: any;
  /** Per-attempt failure history. Without this, recover_refresh wipes the
   *  prior attempt's reason from state and only the final attempt's reason
   *  reaches the audit — making post-mortems on intermittent failures
   *  impossible. */
  priorAttempts?: Array<{ attempt: number; reasonCode: string; reason: string }>;
}

const COLLECTION = 'r365_login_audit';

async function col(): Promise<Collection<LoginAuditDoc>> {
  return (await getDb()).collection<LoginAuditDoc>(COLLECTION);
}

export async function ensureLoginAuditIndexes(): Promise<void> {
  const c = await col();
  await c.createIndex({ runId: 1, startedAt: -1 });
  await c.createIndex({ locationCode: 1, status: 1, startedAt: -1 });
  await c.createIndex({ status: 1, startedAt: -1 });
  console.log(`[r365-login-audit] Indexes ensured on ${COLLECTION}`);
}

/** Insert a `pending` event when the graph starts. Returns the event id. */
export async function recordLoginPending(args: {
  runId:        string;
  locationCode: string;
}): Promise<string> {
  const c = await col();
  const doc: LoginAuditDoc = {
    runId:        args.runId,
    locationCode: args.locationCode,
    startedAt:    new Date(),
    status:       'pending',
    attempts:     1,
  };
  const result = await c.insertOne(doc);
  return result.insertedId.toString();
}

/** Mutate the pending event into its final state when `complete_login_audit`
 *  runs. Idempotent — if the id can't be parsed or the doc is missing, the
 *  call silently no-ops so we never lose the parent flow over an audit gap. */
export async function completeLoginAudit(args: {
  auditEventId:    string;
  status:          LoginAuditStatus;
  attempts:        number;
  detectedUi?:     string | null;
  finalUrl?:       string;
  reasonCode?:     string | null;
  reason?:         string | null;
  visionSteps?:    number;
  pageStateAtFail?: any;
  priorAttempts?:  Array<{ attempt: number; reasonCode: string; reason: string }>;
}): Promise<void> {
  let oid: ObjectId;
  try { oid = new ObjectId(args.auditEventId); } catch { return; }
  const c = await col();
  await c.updateOne(
    { _id: oid },
    {
      $set: {
        status:        args.status,
        attempts:      args.attempts,
        completedAt:   new Date(),
        ...(args.detectedUi      != null && { detectedUi:      args.detectedUi }),
        ...(args.finalUrl        != null && { finalUrl:        args.finalUrl }),
        ...(args.reasonCode      != null && { reasonCode:      args.reasonCode }),
        ...(args.reason          != null && { reason:          args.reason }),
        ...(args.visionSteps     != null && { visionSteps:     args.visionSteps }),
        ...(args.pageStateAtFail != null && { pageStateAtFail: args.pageStateAtFail }),
        ...(args.priorAttempts   != null && args.priorAttempts.length > 0 && { priorAttempts: args.priorAttempts }),
      },
    },
  );
}
