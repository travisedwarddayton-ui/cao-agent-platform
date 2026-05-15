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

/** Number of mapping rows currently in the collection. Used by the auto-seed
 *  guard on the post-login flow. */
export async function getStoreMappingCount(): Promise<number> {
  const col = await storeMappingCol();
  return col.countDocuments({});
}

// ─── Canonical seed data ──────────────────────────────────────────────────
//
// Mirrors scripts/seed-uber-store-mapping.ts. The script is a CLI wrapper
// over the same data; we re-export it here so the post-login flow can
// auto-seed on first connection without anyone needing to ssh anywhere.
//
// Quail Roost has the canonical real UUID + checking account verified
// against Carlos's 2026-05-14 walkthrough. The other 7 carry PLACEHOLDER
// UEM store IDs — they exist so the operator sees all 8 locations on the
// dashboard, but live reconciliation will refuse for them until an
// operator replaces the placeholder with the real UUID from the UEM URL.

export interface DefaultMappingSeed {
  locationCode:        string;
  uemStoreId:          string;
  uemStoreName:        string;
  r365Location:        string;
  r365CheckingAccount: string;
  placeholder:         boolean;
}

export const DEFAULT_CAO_MAPPINGS: DefaultMappingSeed[] = [
  {
    locationCode:        '21 - Quail Roost',
    uemStoreId:          '854065d9-098b-5f62-bf43-4473f14468cd',
    uemStoreName:        'CAO Bakery & Cafe (Quail Roost)',
    r365Location:        '21 - Quail Roost',
    r365CheckingAccount: '14033 - Quail Roost -1813',
    placeholder:         false,
  },
  { locationCode: '01 - Hollywood',                   uemStoreId: 'PLACEHOLDER-hollywood',   uemStoreName: 'CAO Bakery & Cafe (Hollywood)',           r365Location: '01 - Hollywood',                   r365CheckingAccount: '14001 - Hollywood -XXXX',  placeholder: true },
  { locationCode: '03 - Miramar',                     uemStoreId: 'PLACEHOLDER-miramar',     uemStoreName: 'CAO Bakery & Cafe (Miramar)',             r365Location: '03 - Miramar',                     r365CheckingAccount: '14003 - Miramar -XXXX',    placeholder: true },
  { locationCode: '04 - NMB',                         uemStoreId: 'PLACEHOLDER-nmb',         uemStoreName: 'CAO Bakery & Cafe (NMB)',                 r365Location: '04 - NMB',                         r365CheckingAccount: '14004 - NMB -XXXX',        placeholder: true },
  { locationCode: '05 - North Bay Village',           uemStoreId: 'PLACEHOLDER-nbv',         uemStoreName: 'CAO Bakery & Cafe (North Bay Village)',    r365Location: '05 - North Bay Village',           r365CheckingAccount: '14005 - NBV -XXXX',        placeholder: true },
  { locationCode: '06 - Pembroke Pines',              uemStoreId: 'PLACEHOLDER-pembroke',    uemStoreName: 'CAO Bakery & Cafe (Pembroke Pines)',      r365Location: '06 - Pembroke Pines',              r365CheckingAccount: '14006 - Pembroke -XXXX',   placeholder: true },
  { locationCode: '07 - Pinecrest',                   uemStoreId: 'PLACEHOLDER-pinecrest',   uemStoreName: 'CAO Bakery & Cafe (Pinecrest)',           r365Location: '07 - Pinecrest',                   r365CheckingAccount: '14007 - Pinecrest -XXXX',  placeholder: true },
  { locationCode: '99 - 116 West Hallandale Beach Blvd', uemStoreId: 'PLACEHOLDER-hallandale', uemStoreName: '116 West Hallandale Beach Boulevard', r365Location: '99 - 116 West Hallandale Beach Blvd', r365CheckingAccount: '14099 - Hallandale -XXXX', placeholder: true },
];

/** Idempotent seed used by the post-login auto-config. Defaults to the
 *  non-placeholder rows only — Travis 2026-05-15 preference: only show
 *  locations we can actually run. Operator can add the placeholder rows
 *  by passing `includePlaceholders: true` or by hitting the per-row
 *  /admin/store-mapping route. */
export async function seedDefaultCaoMappings(
  opts: { includePlaceholders?: boolean } = {},
): Promise<{ rowsSeeded: number; rowsSkippedExisting: number }> {
  const target = opts.includePlaceholders
    ? DEFAULT_CAO_MAPPINGS
    : DEFAULT_CAO_MAPPINGS.filter(r => !r.placeholder);

  let seeded = 0;
  let skipped = 0;
  for (const row of target) {
    const existing = await lookupStoreTriple(row.locationCode);
    if (existing.status === 'fresh') {
      skipped += 1;
      continue;
    }
    await upsertStoreTriple({
      locationCode:        row.locationCode,
      uemStoreId:          row.uemStoreId,
      uemStoreName:        row.uemStoreName,
      r365Location:        row.r365Location,
      r365CheckingAccount: row.r365CheckingAccount,
      lastVerifiedAt:      new Date(),
    });
    seeded += 1;
  }
  return { rowsSeeded: seeded, rowsSkippedExisting: skipped };
}
