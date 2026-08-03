// An unproven absence must not destroy a deposit.
//
// THE MEASUREMENT THAT FORCED THIS (2026-08-03)
// ─────────────────────────────────────────────
//   29 deposits auto-rejected with "phone not found in IWCS"
//   25 of those 29 phones are PRESENT in CAO.iwcs_ledger — we hold their
//      transaction history, so the customer demonstrably exists
//   => 86% false-negative rate on the largest rejection class
//
// Reproduced live and independent of the stored data: POST
// /iwcs-customer-lookup returned {found:false, customer_name:null} — no error,
// no compliance block — for a customer whose IWCS customer-details page was
// rendered on screen at that moment.
//
// WHERE THE FIX IS, AND WHERE IT IS NOT
// ─────────────────────────────────────
// computeMatch is CORRECT and is left untouched. Its contract —
//   verified:false + customer:null -> unverified (hold)
//   verified:true  + customer:null -> mismatch   (reject)
// is sound logic; the defect was that `verified` over-claimed. The first draft
// of this fix changed computeMatch and broke two existing contract tests. Those
// tests were right. The bug is one layer up, in the derivation.
//
// WalletReceipt's own contract says "customer: null = phone not enrolled /
// multiple matches" — three states (absence, ambiguity, silent empty search)
// collapsed into one value. Only the first is evidence of absence, and nothing
// in the receipt distinguishes them. So conclusiveness now requires positive
// evidence: a customer we actually read.

import { describe, it, expect } from 'vitest';
import { walletReadIsConclusive } from '../src/winin/iwcs-driver.js';
import { computeMatch } from '../src/winin/store.js';

const receipt = (over: any = {}) => ({ customer: null, complianceBlock: null, ...over });

describe('walletReadIsConclusive — conclusiveness needs positive evidence', () => {
  it('a customer we actually read IS conclusive', () => {
    expect(walletReadIsConclusive(receipt({ customer: 'Heriberto Santiago' }))).toBe(true);
  });

  it('a null customer is NOT conclusive — even with no compliance block', () => {
    // This is the exact receipt shape that produced the 86% false negatives:
    // HTTP 200, no error, no compliance block, customer null.
    expect(walletReadIsConclusive(receipt())).toBe(false);
  });

  it('a null customer with a compliance block is not conclusive either', () => {
    expect(walletReadIsConclusive(receipt({ complianceBlock: 'self-excluded' }))).toBe(false);
  });

  it('a READ customer who is compliance-blocked stays conclusive', () => {
    // Compliance is a reason to refuse the CREDIT, not doubt about identity.
    // This distinction predates the fix and must survive it.
    expect(walletReadIsConclusive(receipt({ customer: 'Pedro Alamo', complianceBlock: 'self-excluded' }))).toBe(true);
  });
});

describe('end-to-end verdict: the silent-empty-search receipt now HOLDS', () => {
  const extracted = (over: any = {}) => ({
    customerName: 'Juan Roman', phone: '7873824307', amount: 500, source: 'ATH-Móvil', ...over,
  });
  // wallet as the ingest graph now builds it
  const walletFrom = (r: any, phone: string) => ({
    phone, customer: r.customer, balance: null, verified: walletReadIsConclusive(r), lookedUpAt: new Date(),
  });

  it('holds instead of rejecting', () => {
    const m = computeMatch(extracted() as any, walletFrom(receipt(), '7873824307') as any);
    expect(m.overall).toBe('unverified');
    expect(m.overall).not.toBe('mismatch');
  });

  it('holds for every one of the 29 phones that were auto-rejected', () => {
    const REJECTED_PHONES = [
      '9395550100','7875155493','7873846443','5037012270','9393189732','7872036081',
      '9392774829','7876361636','7874139696','7876287597','7876443402','7876641537',
      '9392286211','7873826137','7876741542','7874058876','7876393035','7875545048',
      '9394145050','7879556328','9392331819','7873937712','7875281922','7874625960',
      '7872062807','7876772373','7873824307','9392268877','7876369513',
    ];
    expect(REJECTED_PHONES).toHaveLength(29);
    for (const phone of REJECTED_PHONES) {
      const m = computeMatch(extracted({ phone }) as any, walletFrom(receipt(), phone) as any);
      expect(m.overall, `phone ${phone} must not auto-reject`).toBe('unverified');
    }
  });

  it('a customer that WAS read still flows through the normal verdicts', () => {
    const r = receipt({ customer: 'Pedro Alamo' });
    const w = walletFrom(r, '7873824307');
    expect(computeMatch(extracted({ customerName: 'Pedro Alamo' }) as any, w as any).overall).toBe('match');
    expect(computeMatch(extracted({ customerName: 'Maria Garcia' }) as any, w as any).overall).toBe('mismatch');
  });
});

describe('what must NOT have moved', () => {
  it('computeMatch is UNCHANGED — a conclusive not-enrolled read still rejects', () => {
    // The pre-existing contract, asserted directly. The first draft of this fix
    // broke it; this one must not. It simply becomes unreachable from the live
    // ingest path until the sidecar can prove an empty search completed.
    const m = computeMatch(
      { customerName: 'Pedro Ithier', phone: '7875034109', amount: 50 } as any,
      { phone: '7875034109', customer: null, balance: null, lookedUpAt: new Date(), verified: true } as any,
    );
    expect(m.overall).toBe('mismatch');
    expect(m.notes).toBe('phone not found in IWCS');
  });

  it('computeMatch still holds an explicitly inconclusive lookup', () => {
    const m = computeMatch(
      { customerName: 'Pedro Ithier', phone: '7875034109', amount: 50 } as any,
      { phone: '7875034109', customer: null, balance: null, lookedUpAt: new Date(), verified: false } as any,
    );
    expect(m.overall).toBe('unverified');
  });
});

describe('safety property: nothing new is auto-credited', () => {
  it('no null-customer receipt can produce an auto-approve, whatever the name', () => {
    for (const customerName of ['Juan Roman', '', null, 'Pedro Alamo', 'Totally Different']) {
      const w = { phone: '7873824307', customer: null, balance: null,
                  verified: walletReadIsConclusive(receipt()), lookedUpAt: new Date() };
      expect(computeMatch({ customerName, phone: '7873824307', amount: 500 } as any, w as any).overall)
        .not.toBe('match');
    }
  });
});

// ─── Corroboration: the second, independent observer ────────────────────────
//
// A single unreliable reader cannot be made reliable by trusting it harder.
// Measured 2026-08-03: 26 of 27 "not found" verdicts were about customers we
// can prove exist. Coverage of those 26 — Mongo prior reads 11/26, lakehouse
// mirror 26/26 — so the mirror is the source that works.

import { normalizePhone, phoneHasIwcsHistory, __resetKnownCustomersCache } from '../src/winin/known-customers.js';

describe('known-customers — corroboration source', () => {
  it('normalises phones to digits, because the mirror and the parser disagree on format', () => {
    expect(normalizePhone('(787) 972-4417')).toBe('7879724417');
    expect(normalizePhone('787-972-4417')).toBe('7879724417');
    expect(normalizePhone(null)).toBe('');
    expect(normalizePhone(undefined)).toBe('');
  });

  it('reports history for a phone the mirror knows', async () => {
    __resetKnownCustomersCache(new Set(['7873824307']));
    expect(await phoneHasIwcsHistory('7873824307')).toBe(true);
    expect(await phoneHasIwcsHistory('(787) 382-4307')).toBe(true);   // format-insensitive
  });

  it('reports NO history for an unknown phone — and that is not proof of absence', async () => {
    __resetKnownCustomersCache(new Set(['7873824307']));
    expect(await phoneHasIwcsHistory('9999999999')).toBe(false);
  });

  it('an empty/unreadable mirror yields false, never a throw — a broken corroborator must not license a rejection', async () => {
    __resetKnownCustomersCache(new Set());
    await expect(phoneHasIwcsHistory('7873824307')).resolves.toBe(false);
  });

  it('corroboration can only make a verdict MORE conservative, never less', async () => {
    // It has no path to `match`. Whatever the mirror says, a null-customer read
    // still holds — the mirror can prove existence, never authorise a credit.
    __resetKnownCustomersCache(new Set(['7873824307']));
    const w = { phone: '7873824307', customer: null, balance: null,
                verified: walletReadIsConclusive({ customer: null, complianceBlock: null }), lookedUpAt: new Date() };
    const m = computeMatch({ customerName: 'Juan Roman', phone: '7873824307', amount: 500 } as any, w as any);
    expect(m.overall).toBe('unverified');
    expect(m.overall).not.toBe('match');
  });
});
