// LanceDB persistence adapter for cao_store_mapping.
// Row key = locationCode (the unique constraint in the Mongo version).
// Age/staleness logic stays in uber-store-mapping.ts; this is persistence only.

import type { StoreMappingDoc, RepairResult } from './uber-store-mapping.js';
import {
  getTable, openTableOrNull, packJson, parseJson, schema, f, eq, lit, reviveDates,
} from '../db/lance.js';

const TABLE = 'bakery_reconciliation_store_mapping';
const S = schema([
  f.str('id'),                 // = locationCode
  f.str('location_code'),
  f.str('uem_store_id', true),
  f.str('last_verified_at', true),
  f.str('payload_json'),
]);

function toRow(doc: StoreMappingDoc) {
  return {
    id: doc.locationCode,
    location_code: doc.locationCode,
    uem_store_id: doc.uemStoreId ?? null,
    last_verified_at: doc.lastVerifiedAt ? new Date(doc.lastVerifiedAt).toISOString() : null,
    payload_json: packJson(doc),
  };
}

function fromRow(payload: string): StoreMappingDoc {
  const doc = parseJson<StoreMappingDoc>(payload);
  reviveDates(doc as any, ['lastVerifiedAt']);
  return doc;
}

export async function ensureTable(): Promise<void> {
  await getTable(TABLE, S);
}

/** Backfill (Mongo→Lance): merge-upsert mappings verbatim (keyed on locationCode). */
export async function backfill(docs: StoreMappingDoc[]): Promise<number> {
  if (!docs.length) return 0;
  const t = await getTable(TABLE, S);
  await t.mergeInsert('id').whenMatchedUpdateAll().whenNotMatchedInsertAll().execute(docs.map(toRow));
  return docs.length;
}

export async function getMapping(locationCode: string): Promise<StoreMappingDoc | null> {
  const t = await openTableOrNull(TABLE);
  if (!t) return null;
  const rows = await t.query().where(eq('id', locationCode)).limit(1).toArray();
  return rows.length ? fromRow(rows[0].payload_json) : null;
}

export async function upsertMapping(doc: StoreMappingDoc): Promise<void> {
  const t = await getTable(TABLE, S);
  await t.mergeInsert('id').whenMatchedUpdateAll().whenNotMatchedInsertAll().execute([toRow(doc)]);
}

export async function countMappings(): Promise<number> {
  const t = await openTableOrNull(TABLE);
  if (!t) return 0;
  return t.countRows();
}

export async function listMappings(): Promise<StoreMappingDoc[]> {
  const t = await openTableOrNull(TABLE);
  if (!t) return [];
  const rows = await t.query().toArray();
  return rows.map(r => fromRow(r.payload_json));
}

export async function deleteMapping(locationCode: string): Promise<void> {
  const t = await openTableOrNull(TABLE);
  if (t) await t.delete(eq('id', locationCode));
}

export async function purgeMappings(): Promise<number> {
  const t = await openTableOrNull(TABLE);
  if (!t) return 0;
  const n = await t.countRows();
  if (n > 0) await t.delete('1 = 1');
  return n;
}

/** Placeholder-mapping repair (cross-table: mapping + ledger). Renames every
 *  `?? - X` mapping to its canonical R365 code and re-keys the ledger rows that
 *  carried the placeholder code. Idempotent — no-op when no placeholders exist. */
export async function repairPlaceholderMappings(): Promise<RepairResult> {
  const { lookupCanonicalCodeForShopName } = await import('./uber-store-mapping.js');
  const ledger = await import('./uber-ledger.lance.js');

  const mapT = await openTableOrNull(TABLE);
  if (!mapT) return { mappingsRepaired: 0, ledgerRowsRepaired: 0, remainingPlaceholders: [] };
  // `?` is a literal in SQL LIKE (only `_` and `%` are wildcards).
  const placeholders = (await mapT.query().where("location_code LIKE '?? - %'").toArray())
    .map(r => fromRow(r.payload_json));

  let mappingsRepaired = 0, ledgerRowsRepaired = 0;
  const remaining: string[] = [];

  for (const ph of placeholders) {
    const canonical = lookupCanonicalCodeForShopName(ph.uemStoreName);
    if (!canonical) { remaining.push(ph.locationCode); continue; }

    // 1. Upsert the canonical mapping, preserving the (still-placeholder)
    //    uemStoreId so the ingest auto-seed doesn't keep re-running.
    await upsertMapping({
      ...ph,
      locationCode:   canonical,
      r365Location:   canonical,
      lastVerifiedAt: ph.lastVerifiedAt instanceof Date ? ph.lastVerifiedAt : new Date(),
    });

    // 2. Re-key ledger rows carrying the placeholder locationCode.
    const lt = await getLedgerTable(ledger);
    const oldRows = (await lt.query().where(eq('location_code', ph.locationCode)).toArray())
      .map((r: any) => ledger.ledgerFromRow(r.payload_json));
    for (const oldRow of oldRows) {
      const newId = `${canonical}:${oldRow.payPeriodStart}`;
      const collision = await lt.query().where(eq('id', newId)).limit(1).toArray();
      if (collision.length) { await lt.delete(eq('id', oldRow._id)); continue; }
      const rekeyed = { ...oldRow, _id: newId, locationCode: canonical, updatedAt: new Date() };
      await lt.mergeInsert('id').whenMatchedUpdateAll().whenNotMatchedInsertAll()
        .execute([ledger.ledgerToRow(rekeyed)]);
      await lt.delete(eq('id', oldRow._id));
      ledgerRowsRepaired += 1;
    }

    // 3. Delete the placeholder mapping.
    await deleteMapping(ph.locationCode);
    mappingsRepaired += 1;
  }

  return { mappingsRepaired, ledgerRowsRepaired, remainingPlaceholders: remaining };
}

async function getLedgerTable(ledger: typeof import('./uber-ledger.lance.js')) {
  const { getTable } = await import('../db/lance.js');
  return getTable(ledger.UBER_LEDGER_TABLE, ledger.UBER_LEDGER_SCHEMA);
}

export { TABLE as STORE_MAPPING_TABLE, S as STORE_MAPPING_SCHEMA, toRow as storeMappingToRow, fromRow as storeMappingFromRow, lit };
