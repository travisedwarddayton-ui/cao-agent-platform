// LanceDB persistence adapter for the CSV-ingest audit log.
// Keyed by SHA-256 content hash. recordCsvIngest is a read-modify-write
// (first-write-wins for firstOutcome/firstResult, always bump lastSeenAt + inc
// attemptCount), so it runs under withRowLock to stay atomic per hash — the
// Lance equivalent of Mongo's $setOnInsert/$set/$inc upsert.

import type { CsvIngestAuditDoc, PriorIngest } from './uber-csv-ingest-audit.js';
import {
  getTable, openTableOrNull, withRowLock, packJson, parseJson,
  schema, f, eq, reviveDates,
} from '../db/lance.js';

const TABLE = 'bakery_reconciliation_uber_csv_audit';
const S = schema([f.str('id'), f.str('last_seen_at'), f.str('payload_json')]);

function toRow(doc: CsvIngestAuditDoc) {
  return {
    id: doc._id,
    last_seen_at: doc.lastSeenAt.toISOString(),
    payload_json: packJson(doc),
  };
}

function fromRow(payload: string): CsvIngestAuditDoc {
  const doc = parseJson<CsvIngestAuditDoc>(payload);
  reviveDates(doc, ['firstSeenAt', 'lastSeenAt']);
  return doc;
}

export async function ensureTable(): Promise<void> {
  await getTable(TABLE, S);
}

/** Backfill (Mongo→Lance): merge-upsert docs verbatim. */
export async function backfill(docs: CsvIngestAuditDoc[]): Promise<number> {
  if (!docs.length) return 0;
  const t = await getTable(TABLE, S);
  await t.mergeInsert('id').whenMatchedUpdateAll().whenNotMatchedInsertAll().execute(docs.map(toRow));
  return docs.length;
}

export async function purge(): Promise<number> {
  const t = await openTableOrNull(TABLE);
  if (!t) return 0;
  const n = await t.countRows();
  if (n > 0) await t.delete('1 = 1');
  return n;
}

export async function count(): Promise<number> {
  const t = await openTableOrNull(TABLE);
  if (!t) return 0;
  return t.countRows();
}

export async function listRecent(limit: number): Promise<CsvIngestAuditDoc[]> {
  const t = await openTableOrNull(TABLE);
  if (!t) return [];
  const rows = await t.query().toArray();
  return rows.map(r => fromRow(r.payload_json))
    .sort((a, b) => new Date(b.lastSeenAt).getTime() - new Date(a.lastSeenAt).getTime())
    .slice(0, limit);
}

export async function getPriorCsvIngest(hash: string): Promise<PriorIngest | null> {
  const t = await openTableOrNull(TABLE);
  if (!t) return null;
  const rows = await t.query().where(eq('id', hash)).limit(1).toArray();
  if (!rows.length) return null;
  const doc = fromRow(rows[0].payload_json);
  return {
    hash,
    firstSeenAt:  doc.firstSeenAt,
    attemptCount: doc.attemptCount,
    firstOutcome: doc.firstOutcome,
    firstResult:  doc.firstResult,
  };
}

export async function recordCsvIngest(args: {
  hash:    string;
  outcome: 'ingested' | 'refused' | 'failed';
  result:  NonNullable<CsvIngestAuditDoc['firstResult']>;
}): Promise<void> {
  await withRowLock(`${TABLE}:${args.hash}`, async () => {
    const t = await getTable(TABLE, S);
    const existing = await t.query().where(eq('id', args.hash)).limit(1).toArray();
    const now = new Date();
    if (existing.length) {
      const doc = fromRow(existing[0].payload_json);
      doc.attemptCount += 1;
      doc.lastSeenAt = now;
      await t.update({
        where: eq('id', args.hash),
        values: { last_seen_at: now.toISOString(), payload_json: packJson(doc) },
      });
    } else {
      const doc: CsvIngestAuditDoc = {
        _id:          args.hash,
        firstSeenAt:  now,
        lastSeenAt:   now,
        attemptCount: 1,
        firstOutcome: args.outcome,
        firstResult:  args.result,
      };
      await t.add([toRow(doc)]);
    }
  });
}
