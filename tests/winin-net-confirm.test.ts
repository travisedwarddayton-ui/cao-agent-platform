// Same-day expected-net helper + driver plumbing for the post-commit CONFIRM
// gate (WININ-001 net-reconciliation backstop).

import { describe, it, expect } from 'vitest';
import { sameDayExpectedNetCents, utcYyyymmdd, keyYyyymmdd } from '../src/winin/net-confirm.js';
import { CitrixSidecarDriver } from '../src/winin/iwcs-driver-citrix.js';

describe('utcYyyymmdd / keyYyyymmdd', () => {
  it('formats a UTC day', () => {
    expect(utcYyyymmdd(new Date('2026-07-22T15:00:00Z'))).toBe('20260722');
    expect(utcYyyymmdd('2026-07-22T00:00:00Z')).toBe('20260722');
    expect(utcYyyymmdd(undefined)).toBeNull();
    expect(utcYyyymmdd('nonsense')).toBeNull();
  });
  it('extracts the day from a WININ key', () => {
    expect(keyYyyymmdd('WININ-20260722-6be0d60209ba')).toBe('20260722');
    expect(keyYyyymmdd('no-date')).toBeNull();
    expect(keyYyyymmdd(null)).toBeNull();
  });
});

describe('sameDayExpectedNetCents', () => {
  const prop = (amount: number, receivedAt: string, status = 'approved') =>
    ({ extracted: { amount }, receivedAt, status }) as any;

  it('sums approved+executed deposits on the target day only', async () => {
    const listFn = (async () => [
      prop(20, '2026-07-22T09:25:00Z'),                 // ✓ today
      prop(10, '2026-07-22T20:00:00Z', 'executed'),     // ✓ today
      prop(50, '2026-07-20T12:00:00Z'),                 // ✗ different day
    ]) as any;
    const cents = await sameDayExpectedNetCents('9392221269', '20260722', listFn);
    expect(cents).toBe(3000);                            // $20 + $10
  });

  it('is 0 when nothing matches the day', async () => {
    const listFn = (async () => [prop(50, '2026-07-20T12:00:00Z')]) as any;
    expect(await sameDayExpectedNetCents('9', '20260722', listFn)).toBe(0);
  });

  it('ignores non-positive / malformed amounts', async () => {
    const listFn = (async () => [
      prop(20, '2026-07-22T09:25:00Z'),
      prop(0, '2026-07-22T10:00:00Z'),
      { extracted: {}, receivedAt: '2026-07-22T11:00:00Z', status: 'approved' },
    ]) as any;
    expect(await sameDayExpectedNetCents('9', '20260722', listFn)).toBe(2000);
  });

  it('requests only approved+executed rows for the phone', async () => {
    let opts: any = null;
    const listFn = (async (o: any) => { opts = o; return []; }) as any;
    await sameDayExpectedNetCents('9392221269', '20260722', listFn);
    expect(opts.phone).toBe('9392221269');
    expect(opts.status).toEqual(['approved', 'executed']);
  });
});

describe('executeDeposit plumbing', () => {
  const fakeFetch = (make: (url: string, init: any) => { body: any; status?: number }) =>
    (async (url: string, init: any) => {
      const { body, status = 200 } = make(url, init);
      return { ok: status < 400, status, text: async () => JSON.stringify(body) } as any;
    });
  const baseOpts = { baseUrl: 'http://x:8080', token: 't' };

  it('serializes expectedNetCents as expected_net_cents in the body', async () => {
    let sent: any = null;
    const fetchImpl = fakeFetch((_u, init) => {
      sent = JSON.parse(String(init.body));
      return { body: { phone: '9', amount: 20, balance_before: 0, balance_after: 20, ledger_ref: 'L', evidence_path: null, error: null } };
    });
    const d = new CitrixSidecarDriver({ ...baseOpts, fetchImpl } as any);
    await d.executeDeposit({ phone: '9', amount: 20, note: null, externalRef: 'm', expectedNetCents: 4000 });
    expect(sent.expected_net_cents).toBe(4000);
  });

  it('reads over_credited from the response into overCredited', async () => {
    const fetchImpl = fakeFetch(() => ({
      body: { phone: '9', amount: 20, balance_before: 0, balance_after: 20, ledger_ref: 'L',
              evidence_path: null, error: 'OVER-CREDITED by $20.00 — HOLD', over_credited: 2000 },
    }));
    const d = new CitrixSidecarDriver({ ...baseOpts, fetchImpl } as any);
    const r = await d.executeDeposit({ phone: '9', amount: 20, note: null, externalRef: 'm' });
    expect(r.overCredited).toBe(2000);
  });
});
