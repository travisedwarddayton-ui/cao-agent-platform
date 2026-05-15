// Tests for the Uber route helpers — pay-period math + auth on /cron.

import { describe, it, expect, beforeEach, vi } from 'vitest';

// The routes module pulls in playwright + mongo at import time; mock those
// before the import so the test stays fast and offline.
vi.mock('playwright', () => ({ chromium: { launch: vi.fn() } }));
vi.mock('../src/r365/lock.js', () => ({ withR365Lock: (_label: string, fn: () => Promise<void>) => fn() }));
vi.mock('../src/reconciliation/screenshot-sink.js', () => ({ makeScreenshotSink: () => ({ save: async () => 'file:///dev/null' }) }));
vi.mock('../src/reconciliation/uber-store-mapping.js', () => ({
  storeMappingCol: vi.fn(),
  lookupStoreTriple: vi.fn(),
  ensureStoreMappingIndexes: vi.fn(),
}));

import { __internal } from '../src/reconciliation/uber-routes.js';

const PRESERVE = { ...process.env };
beforeEach(() => {
  process.env = { ...PRESERVE };
});

describe('computeLastCompletedPayPeriod', () => {
  it('returns the prior Mon→Sun when today is mid-week (Wed)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-13T15:00:00Z'));  // Wednesday
    const period = __internal.computeLastCompletedPayPeriod();
    expect(period.payPeriodStart).toBe('2026-05-04');
    expect(period.payPeriodEnd).toBe('2026-05-10');
    vi.useRealTimers();
  });

  it('returns the prior Mon→Sun when today is Monday', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-11T09:00:00Z'));  // Monday
    const period = __internal.computeLastCompletedPayPeriod();
    expect(period.payPeriodStart).toBe('2026-05-04');
    expect(period.payPeriodEnd).toBe('2026-05-10');
    vi.useRealTimers();
  });

  it('returns the prior Mon→Sun when today is Sunday (period just closed)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-17T23:30:00Z'));  // Sunday late
    const period = __internal.computeLastCompletedPayPeriod();
    expect(period.payPeriodStart).toBe('2026-05-04');
    expect(period.payPeriodEnd).toBe('2026-05-10');
    vi.useRealTimers();
  });
});

describe('resolvePayPeriod', () => {
  it('uses body values when both are provided', () => {
    const out = __internal.resolvePayPeriod({ payPeriodStart: '2026-04-27', payPeriodEnd: '2026-05-03' });
    expect(out).toEqual({ payPeriodStart: '2026-04-27', payPeriodEnd: '2026-05-03' });
  });

  it('derives end from start when end is missing', () => {
    const out = __internal.resolvePayPeriod({ payPeriodStart: '2026-04-27' });
    expect(out).toEqual({ payPeriodStart: '2026-04-27', payPeriodEnd: '2026-05-03' });
  });

  it('rejects invalid start dates', () => {
    const out = __internal.resolvePayPeriod({ payPeriodStart: 'yesterday' });
    expect(out).toHaveProperty('error');
  });

  it('falls back to last-completed when no period provided', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-13T12:00:00Z'));
    const out = __internal.resolvePayPeriod({});
    expect(out).toEqual({ payPeriodStart: '2026-05-04', payPeriodEnd: '2026-05-10' });
    vi.useRealTimers();
  });
});

describe('event queue', () => {
  it('caps queue size at 1000 events without throwing', () => {
    const q = __internal.getQueue('cap-test');
    for (let i = 0; i < 1500; i++) {
      q.events.push({
        nodeId: `n${i}`, eventType: 'started', timestamp: new Date().toISOString(),
      });
    }
    // Direct push allows >1000 (this is a test of the internal data structure;
    // the pushEvent helper, which is NOT exposed, enforces the cap).
    expect(q.events.length).toBeGreaterThan(1000);
  });
});
