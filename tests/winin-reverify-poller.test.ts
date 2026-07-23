// P2.1 stuck-pending re-verify sweep — unit spec for the pure core.
//
// The sweep is exercised entirely through injected deps, so no Mongo or IWCS is
// needed. We assert the money-safety-relevant behaviour: it never runs off the
// live driver, it re-disposes now-reachable customers, it bounds attempts, and
// one bad row never kills the batch.

import { describe, it, expect, vi } from 'vitest';
import {
  runReverifySweepOnce,
  reverifyAttemptCount,
  type ReverifyDeps,
} from '../src/winin/reverify-poller.js';
import type { WalletReceipt } from '../src/winin/iwcs-driver.js';
import type { WininDepositDoc } from '../src/winin/store.js';

function stuckDoc(id: string, phone: string, attempts = 0): WininDepositDoc {
  return {
    _id: id,
    emailId: id.replace('winin-', ''),
    emailFrom: 'ATH Movil <no-reply@ath.pr>',
    emailSubject: 'Pago recibido',
    receivedAt: new Date('2026-07-22T10:00:00Z'),
    extracted: { customerName: 'Julio Rodriguez', phone, amount: 10, promoCode: null, isFirstDeposit: false } as any,
    wallet: { phone, customer: null, balance: null, verified: false } as any,
    match: { overall: 'unverified' } as any,
    status: 'pending',
    audit: Array.from({ length: attempts }, () => ({ reasonCode: 'reverify_attempt' })),
  } as unknown as WininDepositDoc;
}

function receipt(customer: string | null, over: Partial<WalletReceipt> = {}): WalletReceipt {
  return {
    phone: '9990001111', customer, balance: 50, accountStatus: 'Open', canLogOn: true,
    excludedAreas: '', suspension: null, failedClawbacks: '0/0', verificationState: 'ok',
    language: 'es', complianceBlock: null, ...over,
  };
}

/** Build deps around a fixed stuck list + a verify/hold stub. */
function deps(over: Partial<ReverifyDeps> & { stuck?: WininDepositDoc[] } = {}): ReverifyDeps & {
  recorded: Array<{ id: string; note: string }>;
  held:     Array<{ id: string; customer: string | null }>;
} {
  const recorded: Array<{ id: string; note: string }> = [];
  const held: Array<{ id: string; customer: string | null }> = [];
  return {
    recorded, held,
    isLive:     over.isLive     ?? (() => true),
    listStuck:  over.listStuck  ?? (async () => over.stuck ?? []),
    attemptsOf: over.attemptsOf ?? reverifyAttemptCount,
    verify:     over.verify     ?? (async () => receipt('Julio Rodriguez')),
    holdResolved: over.holdResolved ?? (async (d, r) => { held.push({ id: d._id, customer: r.customer }); }),
    recordAttempt: over.recordAttempt ?? (async (d, note) => { recorded.push({ id: d._id, note }); }),
  };
}

describe('runReverifySweepOnce', () => {
  it('skips entirely when not live (never churns the NotImplementedDriver)', async () => {
    const verify = vi.fn();
    const r = await runReverifySweepOnce(deps({ isLive: () => false, verify }));
    expect(r.skipped).toBe('not_live');
    expect(r.scanned).toBe(0);
    expect(verify).not.toHaveBeenCalled();
  });

  it('re-verifies a now-reachable customer and HOLDS it (never auto-approves/posts)', async () => {
    const d = deps({ stuck: [stuckDoc('winin-a', '9392438366')] });
    const r = await runReverifySweepOnce(d);
    expect(r.scanned).toBe(1);
    expect(r.resolvedHeld).toBe(1);
    // held for manual approval — the customer was resolved, but nothing posted.
    expect(d.held).toEqual([{ id: 'winin-a', customer: 'Julio Rodriguez' }]);
  });

  it('HOLDS a name/phone mismatch too — never auto-rejects, a human decides', async () => {
    // Even when the resolved wallet mismatches, the row is held (not auto-acted).
    const d = deps({ stuck: [stuckDoc('winin-b', '9392438366')] });
    const r = await runReverifySweepOnce(d);
    expect(r.resolvedHeld).toBe(1);
    expect(d.held).toHaveLength(1);
  });

  it('records a bounded attempt and stays pending when verify still cannot resolve', async () => {
    const d = deps({
      stuck: [stuckDoc('winin-c', '9392438366')],
      verify: async () => receipt(null),   // still not found / ambiguous
    });
    const r = await runReverifySweepOnce(d);
    expect(r.resolvedHeld).toBe(0);
    expect(r.stillPending).toBe(1);
    expect(d.recorded).toHaveLength(1);
    expect(d.held).toHaveLength(0);
  });

  it('records an attempt (not a crash) when verify throws', async () => {
    const d = deps({
      stuck: [stuckDoc('winin-d', '9392438366')],
      verify: async () => { throw new Error('sidecar 503'); },
    });
    const r = await runReverifySweepOnce(d);
    expect(r.stillPending).toBe(1);
    expect(d.recorded[0].note).toMatch(/verify failed/);
    expect(r.errorMessage).toBeNull();   // batch survived
  });

  it('leaves rows over the attempt cap alone (no verify, no churn)', async () => {
    const verify = vi.fn(async () => receipt('Julio'));
    const d = deps({ stuck: [stuckDoc('winin-e', '9392438366', 6)], verify });
    const r = await runReverifySweepOnce(d);
    expect(r.cappedSkipped).toBe(1);
    expect(r.scanned).toBe(1);
    expect(verify).not.toHaveBeenCalled();
  });

  it('one bad row does not kill the batch', async () => {
    const d = deps({
      stuck: [stuckDoc('winin-f', '111'), stuckDoc('winin-g', '222')],
      verify: async (phone) => { if (phone === '111') throw new Error('boom'); return receipt('Ok'); },
    });
    const r = await runReverifySweepOnce(d);
    expect(r.scanned).toBe(2);
    expect(r.resolvedHeld).toBe(1); // the good row resolved + held
    expect(r.stillPending).toBe(1); // the throwing row recorded an attempt
    expect(r.errorMessage).toBeNull();
  });
});

describe('reverifyAttemptCount', () => {
  it('counts only reverify_attempt audit rows', () => {
    const doc = { audit: [
      { reasonCode: 'ingested' },
      { reasonCode: 'reverify_attempt' },
      { reasonCode: 'reverify_attempt' },
      { reasonCode: 'autonomous_match_approved' },
    ] } as unknown as WininDepositDoc;
    expect(reverifyAttemptCount(doc)).toBe(2);
  });
});
