// Unit tests for the shop-name → R365-code lookup.
//
// No Mongo. Pure-function tests of the normalization + alias logic. The
// repair() flow is integration-tested separately via the ingest graph.

import { describe, it, expect } from 'vitest';
import { lookupCanonicalCodeForShopName } from '../src/reconciliation/uber-store-mapping.js';

describe('lookupCanonicalCodeForShopName', () => {
  it('maps Quail Roost via direct suffix match', () => {
    expect(lookupCanonicalCodeForShopName('CAO Bakery & Cafe (Quail Roost)')).toBe('21 - Quail Roost');
  });

  it('case-insensitive — handles "Cao Bakery" (lowercase a in cao)', () => {
    expect(lookupCanonicalCodeForShopName('Cao Bakery & Cafe (Hollywood)')).toBe('01 - Hollywood');
    expect(lookupCanonicalCodeForShopName('Cao Bakery & Cafe (Miramar)')).toBe('03 - Miramar');
  });

  it('accent-insensitive — handles "Café" with é', () => {
    // CSV uses "Café" for some locations and "Cafe" for others.
    expect(lookupCanonicalCodeForShopName('Cao Bakery & Café (NMB)')).toBe('04 - NMB');
    expect(lookupCanonicalCodeForShopName('Cao Bakery & Café (Pinecrest)')).toBe('07 - Pinecrest');
  });

  it('maps Hallandale via substring match on the raw address form', () => {
    // Canonical UEM name is "116 West Hallandale Beach Boulevard" — no parens.
    // The substring match catches "hallandale" anywhere in the normalized form.
    expect(lookupCanonicalCodeForShopName('116 West Hallandale Beach Boulevard')).toBe('99 - 116 West Hallandale Beach Blvd');
    expect(lookupCanonicalCodeForShopName('Cao Bakery & Cafe (Hallandale)')).toBe('99 - 116 West Hallandale Beach Blvd');
  });

  it('returns null for known-but-unmapped locations (R365 code not yet supplied)', () => {
    expect(lookupCanonicalCodeForShopName('Cao Bakery & Café (Coral Way)')).toBeNull();
    expect(lookupCanonicalCodeForShopName('Cao Bakery & Cafe (Bird Rd)')).toBeNull();
    expect(lookupCanonicalCodeForShopName('Cao Bakery and Cafe (Palmetto Bay)')).toBeNull();
  });

  it('returns undefined for shops we have never catalogued', () => {
    expect(lookupCanonicalCodeForShopName('Some Random Restaurant')).toBeUndefined();
    expect(lookupCanonicalCodeForShopName("Joe's Pizza (Brooklyn)")).toBeUndefined();
  });

  it('handles every CSV shop name from the real export', () => {
    // The 18 distinct shop names found in the operator's 2026-05-15 ingest.
    // Locked here as a regression — any future re-cataloguing must keep
    // these split into "mapped" vs "explicitly known-null".
    const csvShopNames = [
      'CAO Bakery & Cafe (Miramar)',
      'CAO Bakery & Cafe (Quail Roost)',
      'Cao Bakery & Cafe (Bird Rd)',
      'Cao Bakery & Cafe (Fort Lauderdale)',
      'Cao Bakery & Cafe (Hallandale)',
      'Cao Bakery & Cafe (Hollywood)',
      'Cao Bakery & Cafe (North Bay Village)',
      'Cao Bakery & Cafe (Pembroke Pines)',
      'Cao Bakery & Cafe (Sunset)',
      'Cao Bakery & Cafe (Tampa)',
      'Cao Bakery & Café (Coral Way)',
      'Cao Bakery & Café (Flagler)',
      'Cao Bakery & Café (NMB)',
      'Cao Bakery & Café (Pinecrest)',
      'Cao Bakery & Café (South Beach)',
      'Cao Bakery & Café (West Kendall)',
      'Cao Bakery and Cafe (Coral Gables)',
      'Cao Bakery and Cafe (Palmetto Bay)',
    ];
    const results = csvShopNames.map(n => ({ n, code: lookupCanonicalCodeForShopName(n) }));
    const mapped     = results.filter(r => typeof r.code === 'string');
    const knownNull  = results.filter(r => r.code === null);
    const unknown    = results.filter(r => r.code === undefined);
    // 8 are catalogued + mapped (have an R365 code).
    expect(mapped).toHaveLength(8);
    // 10 are catalogued but pending an R365 code from Travis.
    expect(knownNull).toHaveLength(10);
    // Zero unknown — every CSV shop name is at least catalogued.
    expect(unknown).toHaveLength(0);
  });
});
