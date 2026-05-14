// (R365 location) ↔ (UEM store) ↔ (R365 checking account) lookup.
//
// One Mongo collection: `cao_store_mapping`. Operator-editable (this file
// has no write helper — adds happen via the admin route in server.ts).
// Each doc represents one CAO physical store and is the source-of-truth
// for triggering Uber reconciliation per [[CAO Uber Eats payout
// reconciliation — canonical workflow]] R-UBER-1.
//
// Why a node and not a constant: when CAO opens a new bakery or rotates
// a merchant checking account, the mapping must be updateable without
// a redeploy. Compromised mappings (e.g. mismatched checking account)
// would send a deposit to the wrong store's books — the staleness
// guard below catches that class of mistake.

import type { Collection } from 'mongodb';

import { getDb } from '../db/mongo.js';
import type { StoreTriple } from './uber-commit-types.js';

const COLLECTION = 'cao_store_mapping';

/** Max age in days before lookup refuses with `triple_missing`. Operators
 *  must re-verify the mapping (compare UEM store name + R365 location code +
 *  merchant statement checking-account number) and bump `lastVerifiedAt`
 *  to refresh. Lowered via env when a store rotates accounts mid-quarter. */
export const STORE_MAPPING_MAX_AGE_DAYS_DEFAULT = 90;

interface StoreMappingDoc extends StoreTriple {
  /** R365 location code, the key the rest of the platform uses. */
  locationCode: string;
}

export async function storeMappingCol(): Promise<Collection<StoreMappingDoc>> {
  return (await getDb()).collection<StoreMappingDoc>(COLLECTION);
}

export async function ensureStoreMappingIndexes(): Promise<void> {
  const col = await storeMappingCol();
  await col.createIndex({ locationCode: 1 }, { unique: true });
  await col.createIndex({ uemStoreId:   1 });
  console.log(`[store-mapping] Indexes ensured on ${COLLECTION}`);
}

/** Returns the triple for a locationCode if present and fresh, else null.
 *  Stale (older than maxAgeDays) returns null with reason 'stale' so the
 *  graph can distinguish missing-mapping from never-verified-mapping in
 *  its refusal message. */
export async function lookupStoreTriple(
  locationCode: string,
): Promise<{ triple: StoreTriple; status: 'fresh' } | { triple: null; status: 'missing' | 'stale' }> {
  const col = await storeMappingCol();
  const doc = await col.findOne({ locationCode });
  if (!doc) return { triple: null, status: 'missing' };

  const maxAgeDays = parseFloatEnv('STORE_MAPPING_MAX_AGE_DAYS', STORE_MAPPING_MAX_AGE_DAYS_DEFAULT);
  const ageDays    = (Date.now() - new Date(doc.lastVerifiedAt).getTime()) / 86400000;
  if (ageDays > maxAgeDays) {
    return { triple: null, status: 'stale' };
  }

  const triple: StoreTriple = {
    uemStoreId:          doc.uemStoreId,
    uemStoreName:        doc.uemStoreName,
    r365Location:        doc.r365Location,
    r365CheckingAccount: doc.r365CheckingAccount,
    lastVerifiedAt:      new Date(doc.lastVerifiedAt),
  };
  return { triple, status: 'fresh' };
}

export interface UpsertTripleInput extends StoreTriple {
  locationCode: string;
}

/** Operator-driven upsert (called from the admin route). Bumps
 *  `lastVerifiedAt` to now whether the doc existed or not. */
export async function upsertStoreTriple(input: UpsertTripleInput): Promise<void> {
  const col = await storeMappingCol();
  await col.updateOne(
    { locationCode: input.locationCode },
    {
      $set: {
        locationCode:        input.locationCode,
        uemStoreId:          input.uemStoreId,
        uemStoreName:        input.uemStoreName,
        r365Location:        input.r365Location,
        r365CheckingAccount: input.r365CheckingAccount,
        lastVerifiedAt:      new Date(),
      },
    },
    { upsert: true },
  );
}

function parseFloatEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw == null) return fallback;
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}
