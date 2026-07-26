// Preview bundle store.
//
// A PreviewBundle is the artifact of a dry-run vision-approve session. It
// is what the operator reviews before authorizing a live commit.
//
// Lifecycle:
//   1. Created by POST /api/reconciliation/workflow/preview, status='ready'.
//   2. Consumed once by POST /api/reconciliation/workflow/commit. Marked
//      consumed=true; the previewId cannot be reused.
//   3. Expires after PREVIEW_TTL_MIN minutes — the UI state on R365 goes
//      stale fast, and stale screenshots invite mistaken approvals.
//
// One Mongo collection: `dss_preview_bundles`. Indexed for:
//   - lookup by _id (commit path)
//   - TTL eviction by ttlAt (clean up old, unconsumed previews)
//   - recent activity (sorted feed for an admin view)

import type { Collection } from 'mongodb';
import { randomUUID } from 'crypto';
import { getDb } from '../db/mongo.js';
import { useLance } from '../db/lance.js';
import * as L from './preview_store.lance.js';
import type { VisionStep, VisionApproveStatus } from './vision-approve-agent.js';
import type { AccountingDiagnostics, GateReasonCode } from './approval-gates.js';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface PreviewedLocation {
  location:        string;
  status:          VisionApproveStatus;
  reason?:         string;
  steps:           VisionStep[];
  inputTokens:     number;
  outputTokens:    number;
  cacheReadTokens: number;
  durationMs:      number;

  // Accounting snapshot captured at preview time. Commit runs the gate
  // again and refuses unless every field matches this snapshot to the cent.
  // Null only if the gate could not run at all (e.g. browser crash).
  gateOk:          boolean | null;
  gateReasonCode:  GateReasonCode | null;
  gateReason?:     string;
  accounting:      AccountingDiagnostics | null;
}

export interface PreviewBundleDoc {
  _id:           string;        // previewId — UUID
  date:          string;        // ISO YYYY-MM-DD — DSS target date
  generatedAt:   Date;
  generatedBy:   string;        // userId
  generatedByName:  string;
  generatedByEmail: string;
  ttlAt:         Date;          // when this preview expires
  consumed:      boolean;
  consumedAt:    Date | null;
  consumedBy:    string | null;
  locations:     PreviewedLocation[];
}

// ─── Collection + indexes ───────────────────────────────────────────────────

const COLLECTION = 'dss_preview_bundles';

export async function previewBundlesCol(): Promise<Collection<PreviewBundleDoc>> {
  return (await getDb()).collection<PreviewBundleDoc>(COLLECTION);
}

export async function ensurePreviewBundlesIndexes(): Promise<void> {
  if (useLance()) { await L.ensureTable(); return; }
  const col = await previewBundlesCol();
  // TTL-style cleanup: Mongo will delete docs whose ttlAt has passed.
  await col.createIndex({ ttlAt: 1 }, { expireAfterSeconds: 0 });
  // Recent activity feed.
  await col.createIndex({ generatedAt: -1 });
  // Per-user (auditor view: "what previews did Carlos generate this week").
  await col.createIndex({ generatedBy: 1, generatedAt: -1 });
  console.log(`[dss-preview] Indexes ensured on ${COLLECTION}`);
}

/** Delete expired preview bundles. In Lance mode there is no server-side TTL,
 *  so the poller calls this on a cadence; in Mongo mode the TTL index handles
 *  it and this is a no-op. */
export async function sweepExpiredPreviews(): Promise<number> {
  if (!useLance()) return 0;
  return L.sweepExpired(new Date().toISOString());
}

// ─── Writes ─────────────────────────────────────────────────────────────────

export interface CreatePreviewInput {
  date:             string;
  generatedBy:      string;
  generatedByName:  string;
  generatedByEmail: string;
  locations:        PreviewedLocation[];
  ttlMinutes:       number;
}

export async function createPreview(input: CreatePreviewInput): Promise<string> {
  const previewId = randomUUID();
  const now = new Date();
  const ttlAt = new Date(now.getTime() + input.ttlMinutes * 60_000);

  const doc: PreviewBundleDoc = {
    _id:              previewId,
    date:             input.date,
    generatedAt:      now,
    generatedBy:      input.generatedBy,
    generatedByName:  input.generatedByName,
    generatedByEmail: input.generatedByEmail,
    ttlAt,
    consumed:         false,
    consumedAt:       null,
    consumedBy:       null,
    locations:        input.locations,
  };
  if (useLance()) await L.create(doc);
  else await (await previewBundlesCol()).insertOne(doc);
  return previewId;
}

/** Mark a preview consumed. Atomic — returns false if it was already consumed
 *  or has expired. The caller MUST check the return value before commit. */
export async function consumePreview(previewId: string, consumedBy: string): Promise<boolean> {
  if (useLance()) return L.consume(previewId, consumedBy);
  const col = await previewBundlesCol();
  const result = await col.updateOne(
    {
      _id:       previewId,
      consumed:  false,
      ttlAt:     { $gt: new Date() },
    },
    {
      $set: {
        consumed:    true,
        consumedAt:  new Date(),
        consumedBy:  consumedBy,
      },
    },
  );
  return result.modifiedCount === 1;
}

// ─── Reads ──────────────────────────────────────────────────────────────────

export async function getPreview(previewId: string): Promise<PreviewBundleDoc | null> {
  if (useLance()) return L.get(previewId);
  const col = await previewBundlesCol();
  return col.findOne({ _id: previewId });
}

export async function listRecentPreviews(limit = 25): Promise<PreviewBundleDoc[]> {
  if (useLance()) return L.listRecent(limit);
  const col = await previewBundlesCol();
  return col.find({}).sort({ generatedAt: -1 }).limit(limit).toArray();
}
