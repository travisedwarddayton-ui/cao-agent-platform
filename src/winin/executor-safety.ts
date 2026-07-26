// Winin executor safety net (E2) — anomaly AUTO-PAUSE + tick classification.
//
// The autonomous executor posts real money. A bad run — a dead Citrix session, a
// reflowed form, or a burst of duplicate-refusals that signals stale state — must
// HALT ITSELF rather than churn deposit after deposit. These are the pure decision
// functions; executor.ts applies the flag-file side effect. Posture is fail-closed:
// when a threshold trips we latch the pause and a human clears
// /monitor/executor.paused to resume.

export type TickOutcome = 'saved' | 'held' | 'failed';

export interface TickResult {
  found: number;
  posted: number;
  held: number;
  failed: number;
  skipped: number;
}

export interface AutoPauseConfig {
  enabled: boolean;
  maxFailsPerTick: number;
  maxConsecFailTicks: number;
  maxHoldsPerTick: number;
}

export interface AutoPauseState {
  consecFailTicks: number;
}

export interface AutoPauseDecision {
  pause: boolean;
  reason: string | null;
  state: AutoPauseState;
}

// Signals that mean "correctly refused for a money-safety reason" — an EXPECTED
// hold, not a bug. These must NOT count as failures, otherwise a batch of
// legitimate duplicate-refusals would false-trip the failure auto-pause. Holds
// have their own (higher) threshold because a *spike* of them is itself a signal
// (e.g. the queue is full of already-posted deposits / the mirror is stale).
const HOLD_PATTERN =
  /duplicate|needs[_ ]review|\breview\b|name[_ ]variant|over[_ ]cap|amount_over_cap|compliance|already[_ ]posted|double[- ]post/i;

export function classifyOutcome(
  r: { outcome?: string; reasonCode?: string; duplicateOfLedgerRef?: string | null } | null | undefined,
  opts: { threw?: boolean; note?: string } = {},
): TickOutcome {
  if (opts.threw) return 'failed';
  if (r?.outcome === 'saved') return 'saved';
  if (r?.duplicateOfLedgerRef) return 'held';
  const blob = `${r?.reasonCode ?? ''} ${r?.outcome ?? ''} ${opts.note ?? ''}`;
  if (HOLD_PATTERN.test(blob)) return 'held';
  return 'failed';
}

export function autoPauseConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AutoPauseConfig {
  const num = (k: string, d: number) => {
    const n = Number(env[k]);
    return Number.isFinite(n) && n > 0 ? n : d;
  };
  return {
    enabled: String(env.WININ_AUTOPAUSE ?? 'on').toLowerCase() !== 'off',
    maxFailsPerTick: num('WININ_AUTOPAUSE_MAX_FAILS_PER_TICK', 3),
    maxConsecFailTicks: num('WININ_AUTOPAUSE_MAX_CONSEC_FAIL_TICKS', 3),
    maxHoldsPerTick: num('WININ_AUTOPAUSE_MAX_HOLDS_PER_TICK', 6),
  };
}

/**
 * Decide whether the executor should latch its pause after a tick.
 * Rules (any trips): a burst of failures in one tick (systemic), a run of
 * consecutive failing ticks (session likely broken), or a spike of money-safety
 * holds in one tick (stale-state anomaly). Returns the next state so the caller
 * can carry the consecutive-fail counter across ticks.
 */
export function evaluateAutoPause(
  result: TickResult,
  prev: AutoPauseState,
  cfg: AutoPauseConfig,
): AutoPauseDecision {
  const failingTick = result.failed > 0 && result.posted === 0;
  const consecFailTicks = failingTick ? prev.consecFailTicks + 1 : 0;
  const state: AutoPauseState = { consecFailTicks };

  if (!cfg.enabled) return { pause: false, reason: null, state };

  if (result.failed >= cfg.maxFailsPerTick) {
    return {
      pause: true,
      state,
      reason: `${result.failed} failures in one tick (>= ${cfg.maxFailsPerTick}) — systemic error, auto-paused`,
    };
  }
  if (consecFailTicks >= cfg.maxConsecFailTicks) {
    return {
      pause: true,
      state,
      reason: `${consecFailTicks} consecutive failing ticks (>= ${cfg.maxConsecFailTicks}) — session likely broken, auto-paused`,
    };
  }
  if (result.held >= cfg.maxHoldsPerTick) {
    return {
      pause: true,
      state,
      reason: `${result.held} money-safety holds in one tick (>= ${cfg.maxHoldsPerTick}) — stale-state anomaly, auto-paused`,
    };
  }
  return { pause: false, reason: null, state };
}

export interface PauseFlag {
  at: string;
  source: 'auto';
  reason: string;
  result: TickResult;
}

export function buildPauseFlag(at: string, reason: string, result: TickResult): PauseFlag {
  return { at, source: 'auto', reason, result };
}
