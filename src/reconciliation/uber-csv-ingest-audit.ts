// Audit log for the CSV ingest LangGraph. One doc per upload attempt;
// keyed by SHA-256 of the (trimmed) CSV content so a re-upload of the
// same file short-circuits the ingest.
//
// Why content-hash instead of filename: the operator might rename the file
// between drops. The hash is canonical — same bytes → same hash → known
// to be the same data, regardless of who exported it or when.
//
// Storage backend: LanceDB (CAO/bakery_reconciliation_uber_csv_audit) by
// default, or MongoDB when RECON_STORE=mongo. LanceDB adapter:
// uber-csv-ingest-audit.lance.ts.

import type { Collection } from 'mongodb';
import { createHash } from 'crypto';

import { getDb } from '../db/mongo.js';
import { useLance } from '../db/lance.js';
import * as L from './uber-csv-ingest-audit.lance.js';

const COLLECTION = 'uber_csv_ingest_audit';

export interface CsvIngestAuditDoc {
  _id:                    string;            // sha256 hex
  firstSeenAt:            Date;
  lastSeenAt:             Date;
  /** How many times this exact file has been re-dropped. */
  attemptCount:           number;
  /** Outcome of the first ingest. We always replay metadata from the
   *  original ingest — a duplicate drop never invalidates the original. */
  firstOutcome:           'ingested' | 'refused' | 'failed';
  /** Result summary captured on the first successful ingest. */
  firstResult: {
    ordersInFile:         number;
    shopNamesDiscovered:  string[];
    shopNamesAutoMapped:  string[];
    previewsSaved:        number;
    ledgerRowsUpserted:   number;
    dateRange:            { earliestISO: string | null; latestISO: string | null };
    runId:                string;
  } | null;
}

async function col(): Promise<Collection<CsvIngestAuditDoc>> {
  return (await getDb()).collection<CsvIngestAuditDoc>(COLLECTION);
}

export async function ensureCsvIngestAuditIndexes(): Promise<void> {
  if (useLance()) { await L.ensureTable(); return; }
  const c = await col();
  await c.createIndex({ lastSeenAt: -1 });
  console.log(`[csv-ingest-audit] Indexes ensured on ${COLLECTION}`);
}

/** Delete every CSV-ingest audit row. Returns the count removed. */
export async function purgeCsvIngestAudit(): Promise<number> {
  if (useLance()) return L.purge();
  const c = await col();
  const n = await c.countDocuments({});
  await c.deleteMany({});
  return n;
}

/** Row count. */
export async function countCsvIngest(): Promise<number> {
  if (useLance()) return L.count();
  return (await col()).countDocuments({});
}

/** Most-recent audit rows (by lastSeenAt) — for the admin-state diagnostics. */
export async function listRecentCsvIngest(limit = 3): Promise<CsvIngestAuditDoc[]> {
  if (useLance()) return L.listRecent(limit);
  return (await col()).find({}).sort({ lastSeenAt: -1 }).limit(limit).toArray();
}

export function hashCsvContent(csv: string): string {
  // Normalise line endings + strip BOM before hashing so a Windows-vs-Mac
  // re-save of the same data doesn't produce different hashes.
  const normalized = csv.replace(/^﻿/, '').replace(/\r\n/g, '\n').trim();
  return createHash('sha256').update(normalized).digest('hex');
}

export interface PriorIngest {
  hash:                   string;
  firstSeenAt:            Date;
  attemptCount:           number;
  firstOutcome:           'ingested' | 'refused' | 'failed';
  firstResult:            CsvIngestAuditDoc['firstResult'];
}

/** Returns the prior ingest record if this hash has been seen before
 *  (regardless of outcome). Used by the dedupe_check graph node. */
export async function getPriorCsvIngest(hash: string): Promise<PriorIngest | null> {
  if (useLance()) return L.getPriorCsvIngest(hash);
  const doc = await (await col()).findOne({ _id: hash });
  if (!doc) return null;
  return {
    hash,
    firstSeenAt:   doc.firstSeenAt,
    attemptCount:  doc.attemptCount,
    firstOutcome:  doc.firstOutcome,
    firstResult:   doc.firstResult,
  };
}

/** Either record a brand-new ingest OR bump attemptCount on an existing
 *  one. Idempotent — first-write semantics for firstOutcome + firstResult. */
export async function recordCsvIngest(args: {
  hash:                  string;
  outcome:               'ingested' | 'refused' | 'failed';
  result: {
    runId:                string;
    ordersInFile:         number;
    shopNamesDiscovered:  string[];
    shopNamesAutoMapped:  string[];
    previewsSaved:        number;
    ledgerRowsUpserted:   number;
    dateRange:            { earliestISO: string | null; latestISO: string | null };
  };
}): Promise<void> {
  if (useLance()) return L.recordCsvIngest(args);
  const now = new Date();
  const c = await col();
  // First insert wins — subsequent attempts $inc the counter + bump lastSeenAt.
  await c.updateOne(
    { _id: args.hash },
    {
      $setOnInsert: {
        firstSeenAt:    now,
        firstOutcome:   args.outcome,
        firstResult:    args.result,
      },
      $set: {
        lastSeenAt:     now,
      },
      $inc: {
        attemptCount:   1,
      },
    },
    { upsert: true },
  );
}
