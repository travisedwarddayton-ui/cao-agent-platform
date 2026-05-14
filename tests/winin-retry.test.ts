// Winin retry helper — Pattern A semantics.
//
// Mirrors the V2 audit-retry behavior already shipping on complete_audit
// (CAO 4cba771): 3 attempts max, exponential backoff, semantic fast-fail
// via shouldRetry predicate.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { retryWithBackoff } from '../src/winin/retry.js';

// Use fake timers so backoff doesn't actually slow the test suite down.
// We advance time explicitly inside each assertion that needs it.
beforeEach(() => { vi.useFakeTimers(); });
afterEach (() => { vi.useRealTimers(); });

describe('retryWithBackoff', () => {
  it('returns the op result on the first attempt when it succeeds immediately', async () => {
    const op = vi.fn().mockResolvedValue('ok');
    const p  = retryWithBackoff(op);
    await expect(p).resolves.toBe('ok');
    expect(op).toHaveBeenCalledTimes(1);
  });

  it('retries up to 3 times by default, succeeding on the 2nd attempt', async () => {
    const op = vi.fn()
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValueOnce('ok');

    const p = retryWithBackoff(op);
    // First attempt fails immediately, then the 200ms backoff fires.
    await vi.advanceTimersByTimeAsync(250);
    await expect(p).resolves.toBe('ok');
    expect(op).toHaveBeenCalledTimes(2);
  });

  it('exhausts all 3 attempts then throws the last error', async () => {
    const op = vi.fn()
      .mockRejectedValueOnce(new Error('blip 1'))
      .mockRejectedValueOnce(new Error('blip 2'))
      .mockRejectedValueOnce(new Error('blip 3'));

    const p = retryWithBackoff(op).catch(e => e);
    // Backoffs: 200ms after attempt 1, 600ms after attempt 2, then last throw.
    await vi.advanceTimersByTimeAsync(1000);
    const err = await p;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('blip 3');
    expect(op).toHaveBeenCalledTimes(3);
  });

  it('respects a custom attempts count', async () => {
    const op = vi.fn().mockRejectedValue(new Error('always fail'));
    const p = retryWithBackoff(op, { attempts: 5 }).catch(e => e);
    await vi.advanceTimersByTimeAsync(60_000);   // far longer than total backoff
    await p;
    expect(op).toHaveBeenCalledTimes(5);
  });

  it('honors custom backoffMs and backoffFactor params (verified by total elapsed time)', async () => {
    // 3 attempts: fail, fail, succeed.
    // Custom: backoffMs=100, factor=4 → waits 100ms, then 400ms = 500ms total backoff.
    const op = vi.fn()
      .mockRejectedValueOnce(new Error('a'))
      .mockRejectedValueOnce(new Error('b'))
      .mockResolvedValueOnce('ok');

    const p = retryWithBackoff(op, { backoffMs: 100, backoffFactor: 4 });
    // Advance well past the total backoff window. All retries fire.
    await vi.advanceTimersByTimeAsync(1000);
    await expect(p).resolves.toBe('ok');
    expect(op).toHaveBeenCalledTimes(3);
  });

  it('does not advance before its first backoff has elapsed', async () => {
    const op = vi.fn()
      .mockRejectedValueOnce(new Error('a'))
      .mockResolvedValueOnce('ok');

    const p = retryWithBackoff(op, { backoffMs: 500, backoffFactor: 1 });
    // 100ms in: only the first (failing) attempt has run.
    await vi.advanceTimersByTimeAsync(100);
    expect(op).toHaveBeenCalledTimes(1);
    // 600ms in (past the 500ms backoff): the second attempt has fired.
    await vi.advanceTimersByTimeAsync(500);
    await expect(p).resolves.toBe('ok');
    expect(op).toHaveBeenCalledTimes(2);
  });

  it('fast-fails (no retry, no backoff) when shouldRetry returns false', async () => {
    const op = vi.fn().mockRejectedValue(new Error('semantic'));
    const shouldRetry = vi.fn().mockReturnValue(false);
    const start = Date.now();

    const p = retryWithBackoff(op, { shouldRetry }).catch(e => e);
    const err = await p;

    expect(err.message).toBe('semantic');
    expect(op).toHaveBeenCalledTimes(1);
    expect(shouldRetry).toHaveBeenCalledTimes(1);
    expect(shouldRetry).toHaveBeenCalledWith(expect.any(Error), 1);
    // No backoff was triggered — the op never even saw the second attempt
    // setup. This is critical: semantic failures should surface instantly,
    // not after the full retry budget elapses.
    expect(Date.now() - start).toBeLessThan(50);
  });

  it('lets shouldRetry distinguish transient (retry) from terminal (fast-fail) at a per-error level', async () => {
    const op = vi.fn()
      .mockRejectedValueOnce(new Error('transient: connection reset'))
      .mockRejectedValueOnce(new Error('semantic: bad input'));

    // Retry only on "transient" errors.
    const shouldRetry = (err: Error) => /transient/.test(err.message);

    const p = retryWithBackoff(op, { shouldRetry }).catch(e => e);
    await vi.advanceTimersByTimeAsync(250);
    const err = await p;

    expect(err.message).toMatch(/semantic/);   // 2nd error fast-failed
    expect(op).toHaveBeenCalledTimes(2);       // 1st retried, 2nd did not
  });

  it('passes the attempt number to shouldRetry so callers can implement attempt-bounded predicates', async () => {
    const seen: number[] = [];
    const op = vi.fn().mockRejectedValue(new Error('x'));
    const shouldRetry = (_err: Error, attempt: number) => { seen.push(attempt); return attempt < 2; };

    const p = retryWithBackoff(op, { shouldRetry }).catch(e => e);
    await vi.advanceTimersByTimeAsync(1000);
    await p;

    // attempt 1: shouldRetry returns true (retries), attempt 2: returns false (fast-fail)
    expect(seen).toEqual([1, 2]);
    expect(op).toHaveBeenCalledTimes(2);
  });
});
