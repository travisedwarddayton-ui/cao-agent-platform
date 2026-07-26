// LanceDB persistence adapter for the UEM storage-state single-doc store.
// Parallel to uber-r365-state-store.lance.ts. All validation stays in
// uber-uem-state-store.ts; this is a dumb read/write/delete adapter.

import type { UemStorageStateDoc } from './uber-uem-state-store.js';
import { getTable, openTableOrNull, packJson, parseJson, schema, f, eq } from '../db/lance.js';

const TABLE  = 'bakery_reconciliation_uem_state';
const SINGLE = 'current';
const S = schema([f.str('id'), f.str('payload_json')]);

export async function ensureTable(): Promise<void> {
  await getTable(TABLE, S);
}

export async function readDoc(): Promise<UemStorageStateDoc | null> {
  const t = await openTableOrNull(TABLE);
  if (!t) return null;
  const rows = await t.query().where(eq('id', SINGLE)).limit(1).toArray();
  return rows.length ? parseJson<UemStorageStateDoc>(rows[0].payload_json) : null;
}

export async function writeDoc(doc: UemStorageStateDoc): Promise<void> {
  const t = await getTable(TABLE, S);
  await t.mergeInsert('id').whenMatchedUpdateAll().whenNotMatchedInsertAll()
    .execute([{ id: SINGLE, payload_json: packJson({ ...doc, _id: SINGLE }) }]);
}

export async function deleteDoc(): Promise<void> {
  const t = await openTableOrNull(TABLE);
  if (t) await t.delete(eq('id', SINGLE));
}
