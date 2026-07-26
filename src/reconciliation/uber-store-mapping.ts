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
import { useLance } from '../db/lance.js';
import * as L from './uber-store-mapping.lance.js';

const COLLECTION = 'cao_store_mapping';

/** Max age in days before lookup refuses with `triple_missing`. Operators
 *  must re-verify the mapping (compare UEM store name + R365 location code +
 *  merchant statement checking-account number) and bump `lastVerifiedAt`
 *  to refresh. Lowered via env when a store rotates accounts mid-quarter. */
export const STORE_MAPPING_MAX_AGE_DAYS_DEFAULT = 90;

export interface StoreMappingDoc extends StoreTriple {
  /** R365 location code, the key the rest of the platform uses. */
  locationCode: string;
}

export async function storeMappingCol(): Promise<Collection<StoreMappingDoc>> {
  return (await getDb()).collection<StoreMappingDoc>(COLLECTION);
}

// ─── Backend-dispatched persistence primitives ───────────────────────────────
async function loadMapping(locationCode: string): Promise<StoreMappingDoc | null> {
  if (useLance()) return L.getMapping(locationCode);
  return (await storeMappingCol()).findOne({ locationCode });
}
async function persistMapping(doc: StoreMappingDoc): Promise<void> {
  if (useLance()) return L.upsertMapping(doc);
  await (await storeMappingCol()).updateOne(
    { locationCode: doc.locationCode },
    { $set: {
      locationCode:        doc.locationCode,
      uemStoreId:          doc.uemStoreId,
      uemStoreName:        doc.uemStoreName,
      r365Location:        doc.r365Location,
      r365CheckingAccount: doc.r365CheckingAccount,
      lastVerifiedAt:      doc.lastVerifiedAt,
    } },
    { upsert: true },
  );
}

export async function ensureStoreMappingIndexes(): Promise<void> {
  if (useLance()) { await L.ensureTable(); return; }
  const col = await storeMappingCol();
  await col.createIndex({ locationCode: 1 }, { unique: true });
  await col.createIndex({ uemStoreId:   1 });
  console.log(`[store-mapping] Indexes ensured on ${COLLECTION}`);
}

/** All mapping rows — replaces external `storeMappingCol().find({})` uses. */
export async function listStoreMappings(): Promise<StoreMappingDoc[]> {
  if (useLance()) return L.listMappings();
  return (await storeMappingCol()).find({}).toArray();
}

/** Admin purge — delete every mapping row. Returns the count removed. */
export async function purgeStoreMappings(): Promise<number> {
  if (useLance()) return L.purgeMappings();
  const col = await storeMappingCol();
  const n = await col.countDocuments({});
  await col.deleteMany({});
  return n;
}

/** Returns the triple for a locationCode if present and fresh, else null.
 *  Stale (older than maxAgeDays) returns null with reason 'stale' so the
 *  graph can distinguish missing-mapping from never-verified-mapping in
 *  its refusal message. */
export async function lookupStoreTriple(
  locationCode: string,
): Promise<{ triple: StoreTriple; status: 'fresh' } | { triple: null; status: 'missing' | 'stale' }> {
  const doc = await loadMapping(locationCode);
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
  await persistMapping({
    locationCode:        input.locationCode,
    uemStoreId:          input.uemStoreId,
    uemStoreName:        input.uemStoreName,
    r365Location:        input.r365Location,
    r365CheckingAccount: input.r365CheckingAccount,
    lastVerifiedAt:      new Date(),
  });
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
  if (useLance()) return L.countMappings();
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

// ─── Shop-name → R365 location-code lookup ────────────────────────────────
//
// Used by the CSV ingest graph to convert a UEM shop name (e.g.
// "Cao Bakery & Café (Coral Way)") to the canonical R365 location code
// (e.g. "12 - Coral Way") instead of stamping `?? - Coral Way`.
//
// Keyed by the NORMALIZED parenthetical suffix:
//   - lowercase
//   - é/è → e, á/à → a  (CSV mixes "Café" / "Cafe")
//   - trimmed
//
// The 10 entries marked null are CAO bakery locations whose R365 code I
// don't know yet — Travis will fill them in. Lookups for those return
// null and the ingest graph falls back to `?? - <suffix>`.

const SHOP_NAME_SUFFIX_TO_CODE: Record<string, string | null> = {
  // Known canonical codes (from DEFAULT_CAO_MAPPINGS + Quail Roost).
  'hallandale':        '99 - 116 West Hallandale Beach Blvd',
  'hollywood':         '01 - Hollywood',
  'miramar':           '03 - Miramar',
  'nmb':               '04 - NMB',
  'north bay village': '05 - North Bay Village',
  'pembroke pines':    '06 - Pembroke Pines',
  'pinecrest':         '07 - Pinecrest',
  'quail roost':       '21 - Quail Roost',

  // Known names without canonical codes yet — operator must supply the
  // R365 location code before these will be approvable.
  'bird rd':           null,
  'coral gables':      null,
  'coral way':         null,
  'flagler':           null,
  'fort lauderdale':   null,
  'palmetto bay':      null,
  'south beach':       null,
  'sunset':            null,
  'tampa':             null,
  'west kendall':      null,
};

function normalizeShopSuffix(s: string): string {
  return s.toLowerCase()
    .replace(/[éè]/g, 'e')
    .replace(/[áà]/g, 'a')
    .replace(/[íì]/g, 'i')
    .replace(/[óò]/g, 'o')
    .replace(/[úù]/g, 'u')
    .trim();
}

/**
 * Resolve a UEM shop name to its canonical R365 location code (e.g.
 * `"Cao Bakery & Café (Coral Way)"` → null | `"12 - Coral Way"`).
 *
 * Strategy:
 *   1. Extract the parenthetical suffix at the end of the shop name.
 *      Falls back to the whole string if there's no parens.
 *   2. Normalize it (lowercase, strip accents).
 *   3. Look up in SHOP_NAME_SUFFIX_TO_CODE. Returns the canonical code,
 *      `null` if the location is known-but-unmapped, or `undefined` if
 *      we've never heard of it.
 *
 * Special-case: "116 West Hallandale Beach Boulevard" (no parens) hits
 *   the no-parens fallback and matches via the 'hallandale' key after
 *   suffix extraction would have produced the whole string. Add the
 *   raw address as an explicit key when we encounter it.
 */
export function lookupCanonicalCodeForShopName(shopName: string): string | null | undefined {
  const trimmed = shopName.trim();
  const m       = /\(([^)]+)\)\s*$/.exec(trimmed);
  const suffix  = (m ? m[1] : trimmed).trim();
  const key     = normalizeShopSuffix(suffix);
  // Direct match.
  if (key in SHOP_NAME_SUFFIX_TO_CODE) return SHOP_NAME_SUFFIX_TO_CODE[key];
  // Substring match — handles "116 west hallandale beach boulevard" by
  // detecting "hallandale" inside the full address.
  for (const k of Object.keys(SHOP_NAME_SUFFIX_TO_CODE)) {
    if (key.includes(k)) return SHOP_NAME_SUFFIX_TO_CODE[k];
  }
  return undefined;
}

// ─── Repair: rename `?? - X` rows to canonical codes ──────────────────────
//
// One-shot data migration. Idempotent — if no `?? -` rows exist, no-op.
// Renames ledger rows by delete+insert (the _id is `locationCode:period`).
// Auto-invoked by getLedgerHandler so the operator sees correct codes on
// the next dashboard load after a deploy.

export interface RepairResult {
  mappingsRepaired:      number;
  ledgerRowsRepaired:    number;
  remainingPlaceholders: string[];   // `?? - X` rows we couldn't resolve
}

export async function repairPlaceholderMappings(): Promise<RepairResult> {
  if (useLance()) return L.repairPlaceholderMappings();
  const mapCol = await storeMappingCol();
  // Late-import to avoid a circular ledger ↔ mapping dependency at module load.
  const { uberLedgerCol } = await import('./uber-ledger.js');
  const ledgerCol = await uberLedgerCol();

  // 1. Find every placeholder mapping (locationCode starts with `?? -`).
  const placeholders = await mapCol.find({ locationCode: { $regex: /^\?\? - / } }).toArray();
  let mappingsRepaired   = 0;
  let ledgerRowsRepaired = 0;
  const remaining: string[] = [];

  for (const ph of placeholders) {
    const canonical = lookupCanonicalCodeForShopName(ph.uemStoreName);
    if (!canonical) {
      remaining.push(ph.locationCode);
      continue;
    }

    // 2. Upsert the canonical mapping. Preserve the uemStoreId we already
    //    have (still a placeholder UUID) so the ingest's auto-seed doesn't
    //    keep re-running for the same shop.
    await mapCol.updateOne(
      { locationCode: canonical },
      {
        $set: {
          locationCode:        canonical,
          uemStoreId:          ph.uemStoreId,
          uemStoreName:        ph.uemStoreName,
          r365Location:        canonical,
          r365CheckingAccount: ph.r365CheckingAccount,
          lastVerifiedAt:      ph.lastVerifiedAt instanceof Date ? ph.lastVerifiedAt : new Date(),
        },
      },
      { upsert: true },
    );

    // 3. Rename every ledger row carrying the placeholder locationCode.
    //    Mongo _id is immutable, so it's delete-old + insert-new.
    const oldRows = await ledgerCol.find({ locationCode: ph.locationCode }).toArray();
    for (const oldRow of oldRows) {
      const newId = `${canonical}:${oldRow.payPeriodStart}`;
      // If a canonical-key row already exists (rare — a re-ingest with
      // canonical codes happened after the placeholder run), keep that
      // one and drop the placeholder duplicate.
      const collision = await ledgerCol.findOne({ _id: newId });
      if (collision) {
        await ledgerCol.deleteOne({ _id: oldRow._id });
        continue;
      }
      // Re-key the document.
      const { _id: _drop, ...rest } = oldRow as Record<string, unknown>;
      await ledgerCol.insertOne({
        ...rest as any,
        _id:          newId,
        locationCode: canonical,
        updatedAt:    new Date(),
      });
      await ledgerCol.deleteOne({ _id: oldRow._id });
      ledgerRowsRepaired += 1;
    }

    // 4. Delete the placeholder mapping itself.
    await mapCol.deleteOne({ _id: ph._id });
    mappingsRepaired += 1;
  }

  return { mappingsRepaired, ledgerRowsRepaired, remainingPlaceholders: remaining };
}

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
