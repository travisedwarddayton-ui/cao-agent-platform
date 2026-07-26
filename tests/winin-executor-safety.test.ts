// Executor safety net (E2): tick classification + anomaly auto-pause.
//
// This is the layer that decides when the autonomous money-posting executor must
// HALT ITSELF, so the tests are written against the ways a run goes bad: a burst
// of failures, a slow bleed of failing ticks, and a spike of duplicate-holds that
// signals stale state — plus the false-positive it must NOT trip on (a batch of
// legitimate safety refusals).
import { describe, it, expect } from 'vitest';
import {
  classifyOutcome, evaluateAutoPause, autoPauseConfigFromEnv, buildPauseFlag,
  type AutoPauseConfig, type TickResult,
} from '../src/winin/executor-safety.js';

const CFG: AutoPauseConfig = { enabled: true, maxFailsPerTick: 3, maxConsecFailTicks: 3, maxHoldsPerTick: 6 };
const R = (o: Partial<TickResult>): TickResult => ({ found: 0, posted: 0, held: 0, failed: 0, skipped: 0, ...o });
const S0 = { consecFailTicks: 0 };

describe('classifyOutcome', () => {
  it('a saved post → saved', () => {
    expect(classifyOutcome({ outcome: 'saved' })).toBe('saved');
  });

  it('an EXPECTED safety refusal → held, not failed (so it never false-trips the fail pause)', () => {
    expect(classifyOutcome({ outcome: 'refused', reasonCode: 'duplicate_same_day' })).toBe('held');
    expect(classifyOutcome({ outcome: 'blocked' }, { note: 'duplicate-check: needs human review' })).toBe('held');
    expect(classifyOutcome({ duplicateOfLedgerRef: '97263' })).toBe('held');
    expect(classifyOutcome({ reasonCode: 'amount_over_cap' })).toBe('held');
    expect(classifyOutcome({ reasonCode: 'manual_override_name_variant' })).toBe('held');
  });

  it('a genuine breakage → failed', () => {
    expect(classifyOutcome(null, { threw: true })).toBe('failed');
    expect(classifyOutcome({ outcome: 'iwcs_execution_failed' })).toBe('failed');
    expect(classifyOutcome(undefined)).toBe('failed');
  });

  it('a thrown flag overrides a saved-looking result', () => {
    expect(classifyOutcome({ outcome: 'saved' }, { threw: true })).toBe('failed');
  });
});

describe('evaluateAutoPause', () => {
  it('a clean tick does not pause and resets the consec counter', () => {
    const d = evaluateAutoPause(R({ found: 5, posted: 5 }), { consecFailTicks: 2 }, CFG);
    expect(d.pause).toBe(false);
    expect(d.state.consecFailTicks).toBe(0);
  });

  it('a burst of failures in one tick pauses', () => {
    const d = evaluateAutoPause(R({ found: 4, posted: 1, failed: 3 }), S0, CFG);
    expect(d.pause).toBe(true);
    expect(d.reason).toMatch(/failures in one tick/);
  });

  it('consecutive failing ticks (no posts) latch a pause at the threshold', () => {
    let st = { consecFailTicks: 0 };
    let d = evaluateAutoPause(R({ found: 1, failed: 1 }), st, CFG); expect(d.pause).toBe(false); st = d.state;
    d = evaluateAutoPause(R({ found: 1, failed: 1 }), st, CFG); expect(d.pause).toBe(false); st = d.state;
    d = evaluateAutoPause(R({ found: 1, failed: 1 }), st, CFG); expect(d.pause).toBe(true);
    expect(d.reason).toMatch(/consecutive failing ticks/);
  });

  it('a post in the tick resets the consecutive-fail streak', () => {
    const d = evaluateAutoPause(R({ found: 2, posted: 1, failed: 1 }), { consecFailTicks: 2 }, CFG);
    expect(d.state.consecFailTicks).toBe(0);   // posted>0 → not a failing tick
    expect(d.pause).toBe(false);
  });

  it('a spike of money-safety holds in one tick pauses (stale-state signal)', () => {
    const d = evaluateAutoPause(R({ found: 6, held: 6 }), S0, CFG);
    expect(d.pause).toBe(true);
    expect(d.reason).toMatch(/money-safety holds/);
  });

  it('holds below the threshold do NOT pause — legitimate refusals are fine', () => {
    const d = evaluateAutoPause(R({ found: 3, posted: 1, held: 2 }), S0, CFG);
    expect(d.pause).toBe(false);
  });

  it('disabled config never pauses', () => {
    const d = evaluateAutoPause(R({ found: 9, failed: 9 }), S0, { ...CFG, enabled: false });
    expect(d.pause).toBe(false);
  });
});

describe('autoPauseConfigFromEnv', () => {
  it('defaults ON with sane thresholds', () => {
    const c = autoPauseConfigFromEnv({});
    expect(c.enabled).toBe(true);
    expect(c.maxFailsPerTick).toBe(3);
    expect(c.maxConsecFailTicks).toBe(3);
    expect(c.maxHoldsPerTick).toBe(6);
  });

  it('WININ_AUTOPAUSE=off disables', () => {
    expect(autoPauseConfigFromEnv({ WININ_AUTOPAUSE: 'off' } as any).enabled).toBe(false);
  });

  it('env overrides thresholds and ignores junk', () => {
    const c = autoPauseConfigFromEnv({
      WININ_AUTOPAUSE_MAX_FAILS_PER_TICK: '5', WININ_AUTOPAUSE_MAX_HOLDS_PER_TICK: 'x',
    } as any);
    expect(c.maxFailsPerTick).toBe(5);
    expect(c.maxHoldsPerTick).toBe(6);   // junk → default
  });
});

describe('buildPauseFlag', () => {
  it('captures who/why/when for the operator console', () => {
    const f = buildPauseFlag('2026-07-26T04:00:00Z', 'systemic', R({ found: 3, failed: 3 }));
    expect(f).toMatchObject({ at: '2026-07-26T04:00:00Z', source: 'auto', reason: 'systemic' });
    expect(f.result.failed).toBe(3);
  });
});
