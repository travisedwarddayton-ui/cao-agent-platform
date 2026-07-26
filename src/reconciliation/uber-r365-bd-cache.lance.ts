// LanceDB persistence adapter for the R365 external-BD cache (single doc).
// Business logic (freshness, lookups, enrichment) stays in uber-r365-bd-cache.ts;
// this adapter just persists/loads the one cache document.

import type { R365BdCacheDoc } from './uber-r365-bd-cache.js';
import { getTable, openTableOrNull, packJson, parseJson, schema, f, eq, reviveDates } from '../db/lance.js';

const TABLE  = 'bakery_reconciliation_uber_bd_cache';
const SINGLE = 'current';
const S = schema([f.str('id'), f.str('payload_json')]);

export async function ensureTable(): Promise<void> {
  await getTable(TABLE, S);
}

export async function readDoc(): Promise<R365BdCacheDoc | null> {
  const t = await openTableOrNull(TABLE);
  if (!t) return null;
  const rows = await t.query().where(eq('id', SINGLE)).limit(1).toArray();
  if (!rows.length) return null;
  const doc = parseJson<R365BdCacheDoc>(rows[0].payload_json);
  // Revive Dates so consumers get the same shape Mongo returned (BSON Dates).
  reviveDates(doc, ['scannedAt']);
  for (const bd of doc.bds ?? []) reviveDates(bd as any, ['observedAt']);
  return doc;
}

export async function writeDoc(doc: R365BdCacheDoc): Promise<void> {
  const t = await getTable(TABLE, S);
  await t.mergeInsert('id').whenMatchedUpdateAll().whenNotMatchedInsertAll()
    .execute([{ id: SINGLE, payload_json: packJson({ ...doc, _id: SINGLE }) }]);
}

export async function deleteDoc(): Promise<void> {
  const t = await openTableOrNull(TABLE);
  if (t) await t.delete(eq('id', SINGLE));
}
