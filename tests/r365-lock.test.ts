// Unit tests for the R365 mutex.
//
// Covers the four behaviors callers depend on:
//   1. SERIALIZATION — overlapping acquires execute in queue order, never
//      concurrently. This is the property the 2026-05-13 fix relies on.
//   2. EXCEPTION SAFETY — a thrown body in withR365Lock releases the lock
//      so subsequent acquirers aren't deadlocked.
//   3. RELEASE IDEMPOTENCY — calling the manual release() twice is a no-op
//      (the generator path uses both `finally` blocks and an outer guard).
//   4. STATUS REPORTING — r365LockStatus reflects current holder + idle.

import { describe, it, expect, beforeEach } from 'vitest';
import { withR365Lock, acquireR365Lock, r365LockStatus } from '../src/r365/lock.js';

// Helper — record event order across racing tasks so we can assert
// serialization without timing flakiness.
function tracker() {
  const events: string[] = [];
  return {
    events,
    push: (s: string) => events.push(s),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe('R365 lock — serialization', () => {
  it('overlapping withR365Lock calls execute one at a time, in queue order', async () => {
    const t = tracker();

    const a = withR365Lock('A', async () => {
      t.push('A:start');
      await sleep(30);
      t.push('A:end');
    });
    // Start B and C immediately — both should QUEUE on A, not run concurrently.
    const b = withR365Lock('B', async () => {
      t.push('B:start');
      await sleep(10);
      t.push('B:end');
    });
    const c = withR365Lock('C', async () => {
      t.push('C:start');
      await sleep(10);
      t.push('C:end');
    });

    await Promise.all([a, b, c]);

    // Interleaving is forbidden — A must finish before B starts, etc.
    expect(t.events).toEqual([
      'A:start', 'A:end',
      'B:start', 'B:end',
      'C:start', 'C:end',
    ]);
  });

  it('manual acquireR365Lock + release serializes with withR365Lock', async () => {
    const t = tracker();

    // Acquire lock manually, simulate generator-style yield-and-hold.
    const release = await acquireR365Lock('manual-A');
    t.push('manual-A:held');

    // Queue a withR365Lock task. It must NOT execute while manual-A holds.
    const queued = withR365Lock('B', async () => {
      t.push('B:start');
    });

    // Tick the event loop a few times — B should still be queued.
    await sleep(20);
    expect(t.events).toEqual(['manual-A:held']);

    release();
    await queued;

    expect(t.events).toEqual(['manual-A:held', 'B:start']);
  });
});

describe('R365 lock — exception safety', () => {
  it('a thrown body still releases the lock', async () => {
    const t = tracker();

    const failed = withR365Lock('fails', async () => {
      t.push('fails:start');
      throw new Error('boom');
    }).catch((e) => (e as Error).message);

    // Next acquirer must run despite the prior throw — otherwise the
    // lock leaked and we'd hang here.
    const next = withR365Lock('next', async () => {
      t.push('next:start');
    });

    expect(await failed).toBe('boom');
    await next;

    expect(t.events).toEqual(['fails:start', 'next:start']);
  });
});

describe('R365 lock — release idempotency', () => {
  it('calling the manual release() twice is a no-op', async () => {
    const release = await acquireR365Lock('idem');
    release();
    release();   // must not throw, must not break the next acquirer

    const next = withR365Lock('next', async () => 'ran');
    expect(await next).toBe('ran');
  });
});

describe('R365 lock — re-entrancy (deadlock prevention)', () => {
  it('a nested withR365Lock inside the same context does NOT deadlock and runs inline', async () => {
    const t = tracker();

    await withR365Lock('outer', async () => {
      t.push('outer:start');
      // This is the scenario that would deadlock without re-entrancy:
      // dss-commit-graph's auto_unapprove node calls probeUnapprove(),
      // which is wrapped in withR365Lock. If we waited for the outer lock,
      // we'd be waiting on ourselves forever.
      await withR365Lock('inner-probe', async () => {
        t.push('inner-probe:ran');
      });
      t.push('outer:end');
    });

    expect(t.events).toEqual(['outer:start', 'inner-probe:ran', 'outer:end']);
  });

  it('a nested acquireR365Lock + release inside the same context is a no-op', async () => {
    const t = tracker();

    await withR365Lock('outer', async () => {
      t.push('outer:start');
      const release = await acquireR365Lock('inner-manual');
      t.push('inner-manual:acquired');
      release();
      t.push('inner-manual:released');
      t.push('outer:end');
    });

    expect(t.events).toEqual([
      'outer:start',
      'inner-manual:acquired',
      'inner-manual:released',
      'outer:end',
    ]);
  });

  it('two SEPARATE top-level holders still serialize (re-entrancy does not break the mutex)', async () => {
    const t = tracker();

    // Two distinct top-level callers (no shared async context) — these
    // MUST serialize, otherwise re-entrancy detection is over-broad and
    // the lock is useless.
    const a = withR365Lock('top-A', async () => {
      t.push('A:start');
      await sleep(20);
      t.push('A:end');
    });
    const b = withR365Lock('top-B', async () => {
      t.push('B:start');
      await sleep(5);
      t.push('B:end');
    });

    await Promise.all([a, b]);

    expect(t.events).toEqual(['A:start', 'A:end', 'B:start', 'B:end']);
  });
});

describe('R365 lock — status reporting', () => {
  it('r365LockStatus exposes inFlight while held and null when idle', async () => {
    // Idle baseline first — the previous tests may have left a tick of
    // settling. Give them a beat.
    await sleep(5);
    expect(r365LockStatus().inFlight).toBeNull();

    let observed: ReturnType<typeof r365LockStatus> | null = null;
    await withR365Lock('observe-me', async () => {
      observed = r365LockStatus();
    });

    expect(observed).not.toBeNull();
    expect(observed!.inFlight?.reason).toBe('observe-me');
    expect(observed!.inFlight?.heldMs).toBeGreaterThanOrEqual(0);

    // After release the status is null again.
    await sleep(5);
    expect(r365LockStatus().inFlight).toBeNull();
  });
});
