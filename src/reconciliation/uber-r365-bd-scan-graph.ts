// Out-of-band LangGraph that scans R365 for existing Approved (and
// Unapproved) Bank Deposits, then writes the result to the shared cache
// at uber_r365_external_bd_cache (see uber-r365-bd-cache.ts).
//
// Called by:
//   1. POST /api/uber-reconciliation/admin/scan-r365-bds — operator-
//      triggered "↻ Re-scan R365" + auto-fire on first dashboard load.
//   2. The commit graph's gate_existing_bd_in_r365 node — inline when
//      the cache is stale and the operator clicks Approve.
//
// Topology (5 nodes):
//
//   START
//     │
//     ▼
//   check_cache_freshness  — skip scan if cache fresh (<10 min); short-circuit
//     │                      to complete with cached snapshot
//     ▼
//   r365_login             — reuse R365BdDriver.login() (same as commit graph)
//     │
//     ▼
//   navigate_bd_list       — driver.scrapeBankDepositsList() handles nav + grid
//     │                      reads in one call; vision agents live in the driver
//     ▼
//   write_cache            — upsert uber_r365_external_bd_cache
//     │
//     ▼
//   END
//
// Closes the R-UBER-7 invariant gap: detects BDs Carlos may have created
// manually outside this automation.

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { randomUUID } from 'crypto';

import type { NodeEvent } from './uber-commit-types.js';
import type { R365BdDriver } from './uber-r365-bd-driver.js';
import type { ScreenshotSink } from './vision-approve-agent.js';
import {
  readR365BdCache,
  writeR365BdCache,
  R365_BD_CACHE_TTL_MS,
  type CachedR365BankDeposit,
  type R365BdCacheSnapshot,
} from './uber-r365-bd-cache.js';

// ─── Public input/output ────────────────────────────────────────────────────

export interface UberR365BdScanInput {
  r365Driver:  R365BdDriver;
  sink:        ScreenshotSink;
  /** ISO YYYY-MM-DD lower bound. Default = 12 weeks ago. */
  sinceISO?:   string;
  /** Force a fresh scan even if the cache is still fresh. Used by the
   *  manual "↻ Re-scan R365" dashboard button. Defaults to false. */
  force?:      boolean;
  /** Optional node-event sink for SSE / dashboard streaming. */
  onNodeEvent?: (event: NodeEvent) => void;
  /** Optional runId; auto-allocated otherwise. */
  runId?:      string;
}

export interface UberR365BdScanResult {
  runId:       string;
  outcome:     'scanned' | 'cached' | 'refused' | 'failed';
  reasonCode:  string | null;
  reason:      string | null;
  bdsFound:    number;
  scannedAt:   Date;
  fromCache:   boolean;
  durationMs:  number;
}

// ─── State annotation ───────────────────────────────────────────────────────

const ScanState = Annotation.Root({
  runId:        Annotation<string>(),
  r365Driver:   Annotation<R365BdDriver>(),
  sink:         Annotation<ScreenshotSink>(),
  sinceISO:     Annotation<string>(),
  force:        Annotation<boolean>(),
  onNodeEvent:  Annotation<((e: NodeEvent) => void) | undefined>(),

  cacheSnapshot: Annotation<R365BdCacheSnapshot | null>(),
  bdsFound:     Annotation<CachedR365BankDeposit[]>(),
  outcome:      Annotation<'scanned' | 'cached' | 'refused' | 'failed' | null>(),
  reasonCode:   Annotation<string | null>(),
  reason:       Annotation<string | null>(),
});

type State = typeof ScanState.State;

// ─── Helpers ────────────────────────────────────────────────────────────────

function emit(s: State, ev: Omit<NodeEvent, 'timestamp'>): void {
  const cb = s.onNodeEvent;
  if (!cb) return;
  try { cb({ ...ev, timestamp: new Date().toISOString() }); } catch { /* ignore */ }
}

function fail(reasonCode: string, reason: string): Partial<State> {
  return { outcome: 'failed', reasonCode, reason };
}

// ─── Nodes ──────────────────────────────────────────────────────────────────

async function checkCacheFreshness(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'check_cache_freshness', eventType: 'started' });
  if (s.force) {
    emit(s, { nodeId: 'check_cache_freshness', eventType: 'completed', details: { action: 'forced-rescan' } });
    return { cacheSnapshot: null };
  }
  const snapshot = await readR365BdCache().catch(() => null);
  if (snapshot && snapshot.fresh) {
    emit(s, {
      nodeId: 'check_cache_freshness', eventType: 'completed',
      details: { action: 'use-cached', ageMs: snapshot.ageMs, count: snapshot.bds.length },
    });
    return {
      cacheSnapshot: snapshot,
      outcome:       'cached',
      reasonCode:    'cache_fresh',
      reason:        `Cache age ${(snapshot.ageMs / 1000).toFixed(0)}s < TTL ${(R365_BD_CACHE_TTL_MS / 1000).toFixed(0)}s; using cached snapshot.`,
    };
  }
  emit(s, {
    nodeId: 'check_cache_freshness', eventType: 'completed',
    details: { action: 'rescan-needed', ageMs: snapshot?.ageMs ?? null },
  });
  return { cacheSnapshot: snapshot };
}

async function r365LoginNode(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'r365_login', eventType: 'started' });
  try {
    await s.r365Driver.login();
    emit(s, { nodeId: 'r365_login', eventType: 'completed' });
    return {};
  } catch (err: any) {
    return fail('r365_login_failed', `r365_login: ${err?.message ?? err}`);
  }
}

async function navigateBdList(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'navigate_bd_list', eventType: 'started' });
  try {
    const rows = await s.r365Driver.scrapeBankDepositsList({
      sinceISO: s.sinceISO,
      sink:     s.sink,
      runId:    s.runId,
    });
    const observedAt = new Date();
    const enriched: CachedR365BankDeposit[] = rows.map(r => ({ ...r, observedAt }));
    emit(s, {
      nodeId: 'navigate_bd_list', eventType: 'completed',
      details: {
        rowsScraped: enriched.length,
        approvedCount: enriched.filter(b => b.status === 'Approved').length,
      },
    });
    return { bdsFound: enriched };
  } catch (err: any) {
    return fail('r365_bd_list_scrape_failed', `navigate_bd_list: ${err?.message ?? err}`);
  }
}

async function writeCache(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'write_cache', eventType: 'started' });
  try {
    await writeR365BdCache({
      bds:       s.bdsFound,
      scanRunId: s.runId,
    });
    emit(s, { nodeId: 'write_cache', eventType: 'completed', details: { written: s.bdsFound.length } });
    return { outcome: 'scanned' };
  } catch (err: any) {
    return fail('cache_write_failed', `write_cache: ${err?.message ?? err}`);
  }
}

// ─── Graph construction ─────────────────────────────────────────────────────

function continueOrEnd(next: string) {
  return (s: State): string =>
    (s.outcome != null && s.outcome !== 'scanned')
      ? END
      : next;
}

let _compiled: ReturnType<ReturnType<typeof build>['compile']> | null = null;

function build() {
  return new StateGraph(ScanState)
    .addNode('check_cache_freshness', checkCacheFreshness)
    .addNode('r365_login',            r365LoginNode)
    .addNode('navigate_bd_list',      navigateBdList)
    .addNode('write_cache',           writeCache)

    .addEdge(START, 'check_cache_freshness')
    .addConditionalEdges('check_cache_freshness', continueOrEnd('r365_login'),       ['r365_login', END])
    .addConditionalEdges('r365_login',            continueOrEnd('navigate_bd_list'), ['navigate_bd_list', END])
    .addConditionalEdges('navigate_bd_list',      continueOrEnd('write_cache'),      ['write_cache', END])
    .addEdge('write_cache', END);
}

// ─── Public entry ───────────────────────────────────────────────────────────

function defaultSinceISO(): string {
  // 12 weeks ago — per plan decision #2.
  const d = new Date(Date.now() - 12 * 7 * 86_400_000);
  return d.toISOString().slice(0, 10);
}

export async function runUberR365BdScanGraph(input: UberR365BdScanInput): Promise<UberR365BdScanResult> {
  if (!_compiled) _compiled = build().compile();
  const startedAt = Date.now();
  const runId     = input.runId || randomUUID();

  const final = await _compiled.invoke({
    runId,
    r365Driver:    input.r365Driver,
    sink:          input.sink,
    sinceISO:      input.sinceISO ?? defaultSinceISO(),
    force:         input.force ?? false,
    onNodeEvent:   input.onNodeEvent,
    cacheSnapshot: null,
    bdsFound:      [],
    outcome:       null,
    reasonCode:    null,
    reason:        null,
  } as State);

  const outcome = (final.outcome ?? 'failed') as 'scanned' | 'cached' | 'refused' | 'failed';

  return {
    runId,
    outcome,
    reasonCode: final.reasonCode,
    reason:     final.reason,
    bdsFound:   outcome === 'cached'
                  ? (final.cacheSnapshot?.bds.length ?? 0)
                  : final.bdsFound.length,
    scannedAt:  outcome === 'cached' && final.cacheSnapshot
                  ? final.cacheSnapshot.scannedAt
                  : new Date(),
    fromCache:  outcome === 'cached',
    durationMs: Date.now() - startedAt,
  };
}
