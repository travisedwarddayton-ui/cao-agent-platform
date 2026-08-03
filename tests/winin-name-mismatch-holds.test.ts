// A name mismatch holds for review; it no longer auto-rejects.
//
// THE CASE THIS COMES FROM (2026-08-03, real money)
// ─────────────────────────────────────────────────
// Hery Santiago paid $25 by ATH at 11:20 PR. The proposal was auto-rejected:
//   "name mismatch: email says \"Hery Santiago\" but IWCS says \"Heriberto Sa:\""
// The live IWCS record is account tiagofer90, full name "Heriberto Santiago",
// mobile 7879724417, email hsf7171@outlook.com — the same phone AND the same
// email address as the ATH notification, verified account, last login 42 seconds
// after the payment, trading balance 0.00. It was unambiguously the same person
// and the money was abandoned.
//
// Two independent defects produced that: the matcher has no Hery→Heriberto
// entry (measured: it returns false even on a PERFECT read, so this is not the
// OCR), and the name region OCR truncates. This change fixes neither. It fixes
// the CONSEQUENCE — that a weak signal was allowed to destroy a deposit with no
// retry and no human in the loop.
//
// The invariant these tests defend: 'unverified' holds, 'mismatch' rejects, and
// only an affirmative negative (phone not in IWCS) may reject.

import { describe, it, expect } from 'vitest';
import { computeMatch, namesShareEvidence } from '../src/winin/store.js';

const extracted = (over: any = {}) => ({
  customerName: 'Hery Santiago',
  phone: '7879724417',
  amount: 25,
  source: 'ATH-Móvil',
  ...over,
});
const wallet = (over: any = {}) => ({
  customer: 'Heriberto Santiago',
  balance: 0,
  verified: true,
  ...over,
});

describe('name mismatch → held for review, not rejected', () => {
  it('the real Hery Santiago case no longer auto-rejects', () => {
    const m = computeMatch(extracted() as any, wallet() as any);
    expect(m.overall).toBe('unverified');
    expect(m.overall).not.toBe('mismatch');
    expect(m.phoneFound).toBe(true);
  });

  it('holds on the TRUNCATED read too — the other defect produces the same verdict', () => {
    const m = computeMatch(extracted() as any, wallet({ customer: 'Heriberto Sa:' }) as any);
    expect(m.overall).toBe('unverified');
  });

  it('the note names both sides and says plainly it was not rejected', () => {
    const m = computeMatch(extracted() as any, wallet() as any);
    expect(m.notes).toMatch(/NOT rejected/);
    expect(m.notes).toContain('Hery Santiago');
    expect(m.notes).toContain('Heriberto Santiago');
    expect(m.notes).toContain('7879724417');
  });

  it('nameMatch stays FALSE — we are not pretending the names agree', () => {
    // The verdict softens; the fact does not. A reviewer must still see that the
    // names differ, or holding would be indistinguishable from matching.
    const m = computeMatch(extracted() as any, wallet() as any);
    expect(m.nameMatch).toBe(false);
  });
});

describe('what must still reject, and what must still auto-approve', () => {
  it('phone NOT in IWCS still rejects — that is an affirmative negative', () => {
    const m = computeMatch(extracted() as any, wallet({ customer: null }) as any);
    expect(m.overall).toBe('mismatch');
    expect(m.phoneFound).toBe(false);
    expect(m.notes).toBe('phone not found in IWCS');
  });

  it('an INCONCLUSIVE lookup still holds, never rejects', () => {
    const m = computeMatch(extracted() as any, wallet({ verified: false }) as any);
    expect(m.overall).toBe('unverified');
  });

  it('a genuine name match still auto-approves — the happy path is untouched', () => {
    const m = computeMatch(
      extracted({ customerName: 'Heriberto Santiago' }) as any,
      wallet() as any,
    );
    expect(m.overall).toBe('match');
    expect(m.nameMatch).toBe(true);
  });

  it('identity confirmed by the email address still auto-approves', () => {
    const m = computeMatch(
      extracted({ customerName: null, customerEmail: 'heriberto.santiago@x.com' }) as any,
      wallet() as any,
    );
    expect(m.overall).toBe('match');
  });

  it('a missing name with no email corroboration still holds', () => {
    const m = computeMatch(extracted({ customerName: null }) as any, wallet() as any);
    expect(m.overall).toBe('unverified');
  });
});

describe('the discriminator: overlap holds, no overlap still rejects', () => {
  // Added after the first draft of this fix broke an existing contract test,
  // "genuinely different name still rejects". That test was right: flattening
  // every mismatch to a hold discarded a deliberate safety property. The
  // distinction is whether the two names share ANY evidence.
  it('a genuinely different person still auto-rejects (the contract that predates this fix)', () => {
    const m = computeMatch(
      extracted({ customerName: 'Maria Garcia', phone: '7879670491' }) as any,
      wallet({ customer: 'Pedro Alamo' }) as any,
    );
    expect(m.overall).toBe('mismatch');
  });

  it('shared surname counts as evidence', () => {
    expect(namesShareEvidence('Hery Santiago', 'Heriberto Santiago')).toBe(true);
  });

  it('a truncated token counts as evidence via the prefix rule', () => {
    expect(namesShareEvidence('Hery Santiago', 'Heriberto Sa:')).toBe(true);
    expect(namesShareEvidence('Johnny Alexander Cancel', 'Johnny Alexander Can')).toBe(true);
  });

  it('unrelated names share nothing', () => {
    expect(namesShareEvidence('Maria Garcia', 'Pedro Alamo')).toBe(false);
    expect(namesShareEvidence('', 'Pedro Alamo')).toBe(false);
    expect(namesShareEvidence(null, null)).toBe(false);
  });

  it('a single initial is NOT evidence — otherwise everything overlaps', () => {
    expect(namesShareEvidence('M Garcia', 'M Alamo')).toBe(false);
  });

  it('accents and the stray colon of a truncated read are normalised away', () => {
    expect(namesShareEvidence('José Rodríguez', 'Jose Rodriguez')).toBe(true);
  });
});

describe('the safety property: nothing new is auto-credited', () => {
  it('no input that previously rejected now produces an auto-approve', () => {
    // The only permitted movement is mismatch -> unverified (reject -> hold).
    // match is reachable ONLY through identityConfirmed, which this change does
    // not touch. Enumerated so a future edit cannot quietly widen it.
    const cases = [
      [extracted(), wallet()],
      [extracted(), wallet({ customer: 'Heriberto Sa:' })],
      [extracted({ customerName: 'Totally Different Person' }), wallet()],
      [extracted({ customerName: null }), wallet()],
      [extracted(), wallet({ customer: null })],
      [extracted(), wallet({ verified: false })],
    ] as const;
    for (const [e, w] of cases) {
      expect(computeMatch(e as any, w as any).overall).not.toBe('match');
    }
  });
});
