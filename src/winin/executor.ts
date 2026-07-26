// Winin autonomous deposit executor — the missing drainer.
//
// Auto-approved (or human-approved) deposits sit at status='approved' and the
// UI labels them "queued for Citrix execution…". Nothing was ever built to
// drain that queue, so they never posted. This poller is that drainer: every
// tick it finds approved rows and runs the SAME deposit graph the /execute
// endpoint runs (all money-safety gates — amount cap, idempotency/double-post,
// name match, compliance — are enforced inside the graph). Requires
// WININ_EXECUTE_ENABLED=true on the sidecar or every post fail-closes.
//
// Single-user Citrix session → strictly SEQUENTIAL, one deposit at a time, with
// single-flight so ticks never overlap. Mirrors poller.ts / reconcile-poller.ts.
import { wininCustomersCol } from './customer-store.js';
import { runDepositGraphForProposal, preflightCheck } from './approve-and-execute.js';
import type { WininDepositDoc } from './store.js';
import {
  classifyOutcome, evaluateAutoPause, autoPauseConfigFromEnv, buildPauseFlag,
  type TickResult, type AutoPauseState, type TickOutcome,
} from './executor-safety.js';

const INTERVAL_MS = Number(process.env.WININ_EXECUTOR_INTERVAL_MS) || 60_000;
const FIRST_RUN_DELAY_MS = 25_000;   // let the ingest poller + session settle first

// The graph stamps the audit with who triggered the run.
const EXECUTOR_ACTOR = {
  userId: 'winin-executor',
  name:   'Winin Auto-Executor',
  email:  'winin-executor@system.local',
};

const PAUSE_FLAG = '/monitor/executor.paused';

let _timer: NodeJS.Timeout | null = null;
let _inFlight = false;
let _last: {
  at: string; found: number; posted: number; held: number; failed: number; skipped: number; notes: string[];
} | null = null;
// E2 safety net: carried across ticks so a RUN of failing ticks can latch the
// pause even when no single tick trips the per-tick threshold.
let _pauseState: AutoPauseState = { consecFailTicks: 0 };
// If we ever cannot write the flag file, fail closed IN-PROCESS so this executor
// stops posting even without the shared /monitor mount.
let _softPaused = false;
// Live deposit metrics (E2 "structured counter"): cumulative since process start.
const _metrics = {
  ticks: 0, found: 0, posted: 0, held: 0, failed: 0, skipped: 0,
  autoPauses: 0, lastAutoPauseAt: null as string | null, lastAutoPauseReason: null as string | null,
};

/** Latch the shared pause flag on an anomaly; fail closed in-process if unwritable. */
async function writePauseFlag(at: string, reason: string, result: TickResult): Promise<void> {
  try {
    const { writeFileSync } = await import('fs');
    writeFileSync(PAUSE_FLAG, JSON.stringify(buildPauseFlag(at, reason, result), null, 2));
  } catch (err: any) {
    _softPaused = true;
    console.error(`[winin-executor] could not write pause flag (${err?.message ?? err}) — soft-pausing in-process`);
  }
}

async function approvedDocs(): Promise<WininDepositDoc[]> {
  const col = await wininCustomersCol();
  const custs = await col.find({ 'transactions.status': 'approved' }).toArray();
  const out: WininDepositDoc[] = [];
  for (const c of custs) {
    for (const t of (c.transactions ?? [])) {
      if (t.status === 'approved') out.push(t as unknown as WininDepositDoc);
    }
  }
  // Oldest first — drain in receive order.
  out.sort((a, b) => new Date(a.receivedAt as any).getTime() - new Date(b.receivedAt as any).getTime());
  return out;
}

async function tick(): Promise<void> {
  if (_inFlight) return;
  const cfg = autoPauseConfigFromEnv();
  // Pause switch — MANUAL (an engineer touches the flag while calibrating) OR a
  // latched AUTO-pause from a prior anomalous tick. Either freezes posting until a
  // human clears the flag. _softPaused covers the case where the flag mount is
  // unwritable but this process still must not post.
  try {
    const { existsSync, readFileSync } = await import('fs');
    if (_softPaused || existsSync(PAUSE_FLAG)) {
      let why = _softPaused ? 'soft in-process pause' : PAUSE_FLAG;
      if (!_softPaused) {
        try {
          const f = JSON.parse(readFileSync(PAUSE_FLAG, 'utf8'));
          if (f?.reason) why = `${PAUSE_FLAG}: ${f.reason}`;
        } catch { /* plain (manual) flag, no reason payload */ }
      }
      console.log(`[winin-executor] paused (${why}) — skipping tick`);
      return;
    }
  } catch { /* fs unavailable — proceed */ }
  _inFlight = true;
  const at = new Date().toISOString();
  let posted = 0, held = 0, failed = 0, skipped = 0, consecInTick = 0;
  const notes: string[] = [];
  try {
    const docs = await approvedDocs();
    for (const doc of docs) {
      // Same preflight the /execute endpoint runs — refuse before burning a graph run.
      const pre = preflightCheck(doc);
      if (!pre.ok) { skipped++; notes.push(`${doc._id}: preflight ${pre.reasonCode}`); continue; }
      let cls: TickOutcome = 'failed';
      try {
        const r: any = await runDepositGraphForProposal(doc, EXECUTOR_ACTOR);
        cls = classifyOutcome(r, { note: r?.reasonCode ?? r?.outcome });
        if (cls === 'saved') {
          posted++;
          console.log(`[winin-executor] POSTED ${doc._id} $${doc.extracted?.amount} → ledgerRef=${r?.ledgerRef ?? '?'}`);
        } else if (cls === 'held') {
          held++;
          notes.push(`${doc._id}: HELD ${r?.reasonCode ?? r?.outcome ?? 'safety hold'}`);
        } else {
          failed++;
          notes.push(`${doc._id}: ${r?.reasonCode ?? r?.outcome ?? 'unknown'}`);
        }
      } catch (err: any) {
        cls = 'failed';
        failed++;
        notes.push(`${doc._id}: threw ${err?.message ?? err}`);
      }
      // Mid-tick breaker: stop churning the instant failures run away, before the
      // whole approved queue is burned. The after-tick evaluate latches the pause.
      consecInTick = cls === 'failed' ? consecInTick + 1 : 0;
      if (consecInTick >= cfg.maxFailsPerTick) {
        notes.push(`halting tick early after ${consecInTick} consecutive failures`);
        break;
      }
    }
    const result: TickResult = { found: docs.length, posted, held, failed, skipped };
    const decision = evaluateAutoPause(result, _pauseState, cfg);
    _pauseState = decision.state;
    if (decision.pause && decision.reason) {
      await writePauseFlag(at, decision.reason, result);
      _metrics.autoPauses++;
      _metrics.lastAutoPauseAt = at;
      _metrics.lastAutoPauseReason = decision.reason;
      console.error(`[winin-executor] AUTO-PAUSED: ${decision.reason} — clear ${PAUSE_FLAG} to resume`);
    }
    _metrics.ticks++; _metrics.found += docs.length; _metrics.posted += posted;
    _metrics.held += held; _metrics.failed += failed; _metrics.skipped += skipped;
    if (docs.length) {
      console.log(`[winin-executor] tick: found=${docs.length} posted=${posted} held=${held} failed=${failed} skipped=${skipped}`);
    }
    _last = { at, found: docs.length, posted, held, failed, skipped, notes: notes.slice(0, 12) };
  } catch (err: any) {
    console.error('[winin-executor] tick error:', err?.message ?? err);
    _last = { at, found: 0, posted, held, failed, skipped, notes: [`tick error: ${err?.message ?? err}`] };
  } finally {
    _inFlight = false;
  }
}

/** Start the autonomous executor. Idempotent. */
export function startExecutor(): void {
  if (_timer) return;
  console.log(`[winin-executor] scheduled — every ${INTERVAL_MS / 1000}s, first run in ${FIRST_RUN_DELAY_MS / 1000}s`);
  setTimeout(() => { void tick(); }, FIRST_RUN_DELAY_MS);
  _timer = setInterval(() => { void tick(); }, INTERVAL_MS);
}

export function getExecutorStatus() {
  // Backward-compatible: all prior _last fields stay top-level; add live metrics
  // + the auto-pause state so the operator console can surface WHY it halted.
  return _last
    ? { ..._last, metrics: { ..._metrics }, softPaused: _softPaused, consecFailTicks: _pauseState.consecFailTicks }
    : null;
}
