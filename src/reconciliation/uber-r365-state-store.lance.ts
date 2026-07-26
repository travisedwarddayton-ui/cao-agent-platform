// LanceDB persistence adapter for the R365 storage-state single-doc store.
// All validation/business logic stays in uber-r365-state-store.ts; this file is
// a dumb read/write/delete adapter over the single-row Lance table.

import type { R365StorageStateDoc } from './uber-r365-state-store.js';
import { getTable, openTableOrNull, packJson, parseJson, schema, f, eq, reviveDates } from '../db/lance.js';

const TABLE  = 'bakery_reconciliation_uber_r365_state';
const SINGLE = 'current';
const S = schema([f.str('id'), f.str('payload_json')]);

export async function ensureTable(): Promise<void> {
  await getTable(TABLE, S);
}

export async function readDoc(): Promise<R365StorageStateDoc | null> {
  const t = await openTableOrNull(TABLE);
  if (!t) return null;
  const rows = await t.query().where(eq('id', SINGLE)).limit(1).toArray();
  return rows.length ? parseJson<R365StorageStateDoc>(rows[0].payload_json) : null;
}

export async function writeDoc(doc: R365StorageStateDoc): Promise<void> {
  const t = await getTable(TABLE, S);
  await t.mergeInsert('id').whenMatchedUpdateAll().whenNotMatchedInsertAll()
    .execute([{ id: SINGLE, payload_json: packJson({ ...doc, _id: SINGLE }) }]);
}

export async function deleteDoc(): Promise<void> {
  const t = await openTableOrNull(TABLE);
  if (t) await t.delete(eq('id', SINGLE));
}

// reviveDates is imported for symmetry with other adapters; storage-state docs
// carry only ISO-string timestamps (savedAt), so no revival is needed here.
void reviveDates;
