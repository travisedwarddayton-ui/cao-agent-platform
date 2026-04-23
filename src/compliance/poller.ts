// Hourly poller — the only thing the server needs to call on boot.
//
// Strategy:
//   - Wait briefly after server boot, then run an initial fetch.
//   - Schedule subsequent fetches every REFRESH_INTERVAL_MS.
//   - Run is single-flight: if a previous tick is still running, skip the new one.
//   - After each fetch, rebuild the daily digest.

import { fetchAllSources, ensureAllSourceNodes } from './fetcher.js';
import { buildDailyDigest } from './digest.js';

const REFRESH_INTERVAL_MS = 60 * 60 * 1000;  // 1 hour
const STARTUP_DELAY_MS    = 30 * 1000;       // give Mongo + Neo4j a moment to settle on cold boot

let _running = false;
let _lastResult: { startedAt: Date; finishedAt: Date | null; ok: boolean; perSource: any[] } | null = null;
let _timer: NodeJS.Timeout | null = null;

export function getPollerStatus() {
  return {
    interval:   REFRESH_INTERVAL_MS,
    running:    _running,
    lastResult: _lastResult,
  };
}

export async function runOnce(): Promise<void> {
  if (_running) {
    console.log('[compliance] runOnce skipped — previous tick still in flight');
    return;
  }
  _running = true;
  const startedAt = new Date();
  _lastResult = { startedAt, finishedAt: null, ok: false, perSource: [] };

  try {
    console.log('[compliance] poll start');
    const perSource = await fetchAllSources();
    const digest = await buildDailyDigest();
    const finishedAt = new Date();
    _lastResult = { startedAt, finishedAt, ok: true, perSource };

    const totals = perSource.reduce(
      (acc, r) => ({ found: acc.found + r.itemsFound, neu: acc.neu + r.itemsNew, ok: acc.ok + (r.ok ? 1 : 0) }),
      { found: 0, neu: 0, ok: 0 },
    );
    console.log(`[compliance] poll done in ${((finishedAt.getTime() - startedAt.getTime()) / 1000).toFixed(1)}s — ${totals.ok}/${perSource.length} sources ok, ${totals.found} found, ${totals.neu} new, digest "${digest._id}" (${digest.counts.deadlinesThisWeek} deadlines this week)`);
  } catch (err: any) {
    _lastResult = { startedAt, finishedAt: new Date(), ok: false, perSource: [] };
    console.error(`[compliance] poll failed: ${err.message}`);
  } finally {
    _running = false;
  }
}

export function startPoller(): void {
  if (_timer) return;
  console.log(`[compliance] poller scheduled (every ${REFRESH_INTERVAL_MS / 60000}m, first run in ${STARTUP_DELAY_MS / 1000}s)`);

  // Idempotent source-node bootstrap — tolerates schema not yet being initialized
  // (Neo4j writes inside upsertSourceNode are MERGE so they'll just create the LOB↔Source edge).
  ensureAllSourceNodes().catch(err =>
    console.warn(`[compliance] ensureAllSourceNodes failed: ${err.message}`),
  );

  setTimeout(() => {
    runOnce().catch(err => console.error(`[compliance] initial run error: ${err.message}`));
  }, STARTUP_DELAY_MS);

  _timer = setInterval(() => {
    runOnce().catch(err => console.error(`[compliance] tick error: ${err.message}`));
  }, REFRESH_INTERVAL_MS);
}

export function stopPoller(): void {
  if (_timer) {
    clearInterval(_timer);
    _timer = null;
  }
}
