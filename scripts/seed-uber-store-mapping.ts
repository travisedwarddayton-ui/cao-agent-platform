#!/usr/bin/env tsx
// Seed cao_store_mapping with the 8 CAO bakery locations.
//
// Idempotent — uses upsertStoreTriple, which finds-and-updates by
// locationCode. Quail Roost gets the canonical values from the
// 2026-05-14 walkthrough (real R365 location code + real checking
// account). The other 7 get placeholder UEM store IDs so the rows
// exist; an operator (or a follow-up seed) fills in the real UUIDs
// before live runs.
//
// Run:
//   npx tsx scripts/seed-uber-store-mapping.ts          (Quail Roost only)
//   npx tsx scripts/seed-uber-store-mapping.ts --all    (all 8 placeholders)
//
// Equivalent HTTP route: POST /api/uber-reconciliation/admin/store-mapping

import { upsertStoreTriple } from '../src/reconciliation/uber-store-mapping.js';

interface SeedRow {
  locationCode:        string;
  uemStoreId:          string;
  uemStoreName:        string;
  r365Location:        string;
  r365CheckingAccount: string;
  placeholder?:        boolean;
}

const SEED_ROWS: SeedRow[] = [
  // Canonical — from the 2026-05-14 walkthrough. UEM store ID is the URL
  // segment visible in the frames (real UUID); R365 fields verified.
  {
    locationCode:        '21 - Quail Roost',
    uemStoreId:          '854065d9-098b-5f62-bf43-4473f14468cd',
    uemStoreName:        'CAO Bakery & Cafe (Quail Roost)',
    r365Location:        '21 - Quail Roost',
    r365CheckingAccount: '14033 - Quail Roost -1813',
  },
  // Placeholders — UEM store IDs are PLACEHOLDER; operator must replace
  // with the real UUID (visible in the UEM dashboard URL bar) before
  // running live reconciliation for these locations. R365 location codes
  // come from CAO's canonical chart; checking-account numbers are
  // placeholders (operator fills in the real -XXXX suffix).
  {
    locationCode:        '01 - Hollywood',
    uemStoreId:          'PLACEHOLDER-hollywood',
    uemStoreName:        'CAO Bakery & Cafe (Hollywood)',
    r365Location:        '01 - Hollywood',
    r365CheckingAccount: '14001 - Hollywood -XXXX',
    placeholder:         true,
  },
  {
    locationCode:        '03 - Miramar',
    uemStoreId:          'PLACEHOLDER-miramar',
    uemStoreName:        'CAO Bakery & Cafe (Miramar)',
    r365Location:        '03 - Miramar',
    r365CheckingAccount: '14003 - Miramar -XXXX',
    placeholder:         true,
  },
  {
    locationCode:        '04 - NMB',
    uemStoreId:          'PLACEHOLDER-nmb',
    uemStoreName:        'CAO Bakery & Cafe (NMB)',
    r365Location:        '04 - NMB',
    r365CheckingAccount: '14004 - NMB -XXXX',
    placeholder:         true,
  },
  {
    locationCode:        '05 - North Bay Village',
    uemStoreId:          'PLACEHOLDER-nbv',
    uemStoreName:        'CAO Bakery & Cafe (North Bay Village)',
    r365Location:        '05 - North Bay Village',
    r365CheckingAccount: '14005 - NBV -XXXX',
    placeholder:         true,
  },
  {
    locationCode:        '06 - Pembroke Pines',
    uemStoreId:          'PLACEHOLDER-pembroke',
    uemStoreName:        'CAO Bakery & Cafe (Pembroke Pines)',
    r365Location:        '06 - Pembroke Pines',
    r365CheckingAccount: '14006 - Pembroke -XXXX',
    placeholder:         true,
  },
  {
    locationCode:        '07 - Pinecrest',
    uemStoreId:          'PLACEHOLDER-pinecrest',
    uemStoreName:        'CAO Bakery & Cafe (Pinecrest)',
    r365Location:        '07 - Pinecrest',
    r365CheckingAccount: '14007 - Pinecrest -XXXX',
    placeholder:         true,
  },
  {
    locationCode:        '99 - 116 West Hallandale Beach Blvd',
    uemStoreId:          'PLACEHOLDER-hallandale',
    uemStoreName:        '116 West Hallandale Beach Boulevard',
    r365Location:        '99 - 116 West Hallandale Beach Blvd',
    r365CheckingAccount: '14099 - Hallandale -XXXX',
    placeholder:         true,
  },
];

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const seedAll = args.has('--all');

  const target = seedAll ? SEED_ROWS : SEED_ROWS.filter(r => !r.placeholder);
  console.log(`Seeding ${target.length} mapping row(s) into cao_store_mapping...`);

  let real = 0, placeholder = 0;
  for (const row of target) {
    await upsertStoreTriple({
      locationCode:        row.locationCode,
      uemStoreId:          row.uemStoreId,
      uemStoreName:        row.uemStoreName,
      r365Location:        row.r365Location,
      r365CheckingAccount: row.r365CheckingAccount,
      lastVerifiedAt:      new Date(),
    });
    if (row.placeholder) placeholder += 1; else real += 1;
    console.log(`  ✓ ${row.locationCode}${row.placeholder ? '  [PLACEHOLDER — UEM ID + checking account need real values]' : ''}`);
  }

  console.log('');
  console.log(`Done. ${real} real, ${placeholder} placeholder.`);
  if (placeholder > 0) {
    console.log('');
    console.log('Placeholders need the real UEM store UUID (from the UEM dashboard URL)');
    console.log('and the real checking-account number suffix (-XXXX → -1234) before live');
    console.log('reconciliation runs for those locations. Re-run this script with the real');
    console.log('values, or POST /api/uber-reconciliation/admin/store-mapping per location.');
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('seed failed:', err);
    process.exit(1);
  });
