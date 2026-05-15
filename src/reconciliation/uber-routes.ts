// HTTP routes for Uber reconciliation.
//
// Three surfaces:
//
//   POST /api/uber-reconciliation/run
//     Operator-on-demand button. Body: { locationCodes: string[], payPeriodStart?: string }.
//     If payPeriodStart is omitted, defaults to the most recent completed Mon→Sun
//     window. Runs locations SEQUENTIALLY (Travis 2026-05-14 decision: easier
//     debugging, no Citrix-session contention). Returns a summary.
//
//   GET /api/uber-reconciliation/stream?runId=...
//     SSE stream of NodeEvent + result. Heartbeats every 15s to keep proxies
//     happy. Used by the operator console to render progress live.
//
//   POST /api/uber-reconciliation/cron
//     Cloud-Scheduler-only entry. Authenticated by X-Cron-Token matching
//     UBER_RECON_CRON_TOKEN env var. Runs the full sweep across every
//     locationCode in cao_store_mapping for the last completed pay period.
//
// All routes serialize against any other R365 Playwright session via
// withR365Lock — the same lock that protects DSS approve and the bakery
// poller. Travis 2026-05-13: "we keep them sequential because the
// per-location workflow is already weekly cadence".

import type { Request, Response, Application, RequestHandler } from 'express';
import { randomUUID } from 'crypto';
import { chromium } from 'playwright';

import { withR365Lock }    from '../r365/lock.js';
import { makeScreenshotSink } from './screenshot-sink.js';
import { runUberCommitGraph } from './uber-commit-graph.js';
import {
  PlaywrightVisionUemDriver,
  SimulatedUemDriver,
  NotImplementedUemDriver,
  type UemDriver,
} from './uber-uem-driver.js';
import {
  PlaywrightVisionR365BdDriver,
  SimulatedR365BdDriver,
  NotImplementedR365BdDriver,
  type R365BdDriver,
} from './uber-r365-bd-driver.js';
import { storeMappingCol } from './uber-store-mapping.js';
import type { NodeEvent, UberReconResult } from './uber-commit-types.js';

// ─── Live event bus (in-process, per runId) ────────────────────────────────
//
// A run that's currently executing pushes NodeEvent objects into a queue
// keyed by runId. The SSE handler reads from that queue and forwards. Once
// the run completes we push a terminal `{type: 'result', payload: ...}`
// frame and close the queue. Capped at 1000 events per run to bound memory
// if a client never connects.

interface RunQueue {
  readonly events: Array<NodeEvent | { kind: 'result'; payload: UberReconResult }>;
  done: boolean;
  waiters: Array<() => void>;
}

const RUN_QUEUES = new Map<string, RunQueue>();

function getQueue(runId: string): RunQueue {
  let q = RUN_QUEUES.get(runId);
  if (!q) {
    q = { events: [], done: false, waiters: [] };
    RUN_QUEUES.set(runId, q);
  }
  return q;
}

function pushEvent(runId: string, ev: NodeEvent): void {
  const q = getQueue(runId);
  if (q.events.length >= 1000) return;     // bounded; drop on overflow
  q.events.push(ev);
  flushWaiters(q);
}

function pushResult(runId: string, result: UberReconResult): void {
  const q = getQueue(runId);
  q.events.push({ kind: 'result', payload: result });
  q.done = true;
  flushWaiters(q);
  // GC after a generous grace period so a slow client can still drain.
  setTimeout(() => RUN_QUEUES.delete(runId), 5 * 60_000);
}

function flushWaiters(q: RunQueue): void {
  while (q.waiters.length) {
    const w = q.waiters.shift();
    try { w?.(); } catch { /* swallow */ }
  }
}

// ─── Route registration ────────────────────────────────────────────────────

export interface UberRoutesDeps {
  requireSessionUser: RequestHandler;
}

export function registerUberRoutes(app: Application, deps: UberRoutesDeps): void {
  // Core graph triggers + observation.
  app.post('/api/uber-reconciliation/run',                deps.requireSessionUser, postRunHandler);
  app.get( '/api/uber-reconciliation/stream',                                      getStreamHandler);
  app.post('/api/uber-reconciliation/cron',                                        postCronHandler);
  app.get( '/api/uber-reconciliation/recent',             deps.requireSessionUser, getRecentHandler);

  // Ledger — operator dashboard read + write.
  app.get( '/api/uber-reconciliation/ledger',             deps.requireSessionUser, getLedgerHandler);
  app.post('/api/uber-reconciliation/ledger/run-ready',   deps.requireSessionUser, postRunReadyHandler);
  app.post('/api/uber-reconciliation/ledger/requeue',     deps.requireSessionUser, postRequeueHandler);
  app.post('/api/uber-reconciliation/ledger/mark-approved', deps.requireSessionUser, postMarkApprovedHandler);

  // Admin — seeding + smoke.
  app.post('/api/uber-reconciliation/admin/store-mapping',  deps.requireSessionUser, postUpsertMappingHandler);
  app.post('/api/uber-reconciliation/admin/populate-ledger', deps.requireSessionUser, postPopulateLedgerHandler);
  app.post('/api/uber-reconciliation/admin/smoke',          deps.requireSessionUser, postSmokeHandler);
}

// ─── POST /run ─────────────────────────────────────────────────────────────

interface RunRequestBody {
  locationCodes?:  string[];
  payPeriodStart?: string;
  /** Optional override; otherwise computed from payPeriodStart. */
  payPeriodEnd?:   string;
}

async function postRunHandler(req: Request, res: Response): Promise<void> {
  const body  = (req.body ?? {}) as RunRequestBody;
  const codes = Array.isArray(body.locationCodes) ? body.locationCodes : null;
  if (!codes || codes.length === 0) {
    res.status(400).json({ error: 'locationCodes (string[]) required' });
    return;
  }

  const period = resolvePayPeriod(body);
  if ('error' in period) {
    res.status(400).json({ error: period.error });
    return;
  }

  const user = (req as any).session?.user ?? {
    userId: 'system', name: 'system', email: 'system@cao',
  };
  const userPayload = { userId: user.userId, userName: user.name ?? '', userEmail: user.email ?? '' };

  // Allocate runIds up front so the client can subscribe via SSE before the
  // run actually starts. One runId per (locationCode, payPeriod) tuple.
  const runs = codes.map(locationCode => ({
    runId:        randomUUID(),
    locationCode,
  }));

  // Respond immediately with the runIds; execution happens in the background.
  // Operator console subscribes to each /stream endpoint.
  res.json({
    runs,
    payPeriodStart: period.payPeriodStart,
    payPeriodEnd:   period.payPeriodEnd,
  });

  // Drive the run async — never await before res.json since the client wants
  // SSE-driven progress.
  void executeRunsSequentially({
    runs,
    payPeriodStart: period.payPeriodStart,
    payPeriodEnd:   period.payPeriodEnd,
    user:           userPayload,
    source:         'operator',
  });
}

// ─── POST /cron ────────────────────────────────────────────────────────────

async function postCronHandler(req: Request, res: Response): Promise<void> {
  const expectedToken = process.env.UBER_RECON_CRON_TOKEN;
  const presentedToken = req.header('x-cron-token');
  if (!expectedToken || !presentedToken || expectedToken !== presentedToken) {
    res.status(401).json({ error: 'invalid cron token' });
    return;
  }

  // Refresh ledger first so the cron is self-sufficient — ensures rows
  // exist for last 4 Mon→Sun periods and promotes any expired expected
  // rows to ready. Idempotent.
  try {
    const { populateUberLedger } = await import('./uber-ledger-seeder.js');
    const popResult = await populateUberLedger({});
    console.log(`[uber-routes] cron auto-populate: ${popResult.rowsEnsured} new, ${popResult.rowsPromoted} promoted`);
  } catch (err) {
    console.warn(`[uber-routes] cron auto-populate failed (non-fatal): ${String(err)}`);
  }

  const period = computeLastCompletedPayPeriod();
  // Pull every locationCode from cao_store_mapping. If empty, nothing to do.
  const col   = await storeMappingCol();
  const docs  = await col.find({}, { projection: { locationCode: 1 } }).toArray();
  if (docs.length === 0) {
    res.json({ message: 'no store mappings configured; nothing to run', period });
    return;
  }
  const runs = docs.map(d => ({ runId: randomUUID(), locationCode: d.locationCode }));

  res.json({
    runs,
    payPeriodStart: period.payPeriodStart,
    payPeriodEnd:   period.payPeriodEnd,
  });

  void executeRunsSequentially({
    runs,
    payPeriodStart: period.payPeriodStart,
    payPeriodEnd:   period.payPeriodEnd,
    user:           { userId: 'cron', userName: 'cron', userEmail: 'cron@cao' },
    source:         'cron',
  });
}

// ─── GET /stream ───────────────────────────────────────────────────────────

async function getStreamHandler(req: Request, res: Response): Promise<void> {
  const runId = String(req.query.runId ?? '');
  if (!runId) { res.status(400).end('runId query required'); return; }

  res.setHeader('Content-Type',  'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection',    'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const heartbeat = setInterval(() => {
    try {
      res.write(': keep-alive\n\n');
      (res as any).flush?.();
    } catch { /* peer gone */ }
  }, 15_000);

  let cursor = 0;
  const q = getQueue(runId);

  const drain = (): void => {
    while (cursor < q.events.length) {
      const ev = q.events[cursor++];
      const payload = JSON.stringify(ev);
      const eventType = (ev as any).kind === 'result' ? 'result' : 'node';
      res.write(`event: ${eventType}\ndata: ${payload}\n\n`);
      (res as any).flush?.();
    }
  };

  const tick = (): Promise<void> => new Promise(resolve => {
    if (q.events.length > cursor || q.done) resolve();
    else q.waiters.push(resolve);
  });

  req.on('close', () => {
    clearInterval(heartbeat);
  });

  drain();
  while (!q.done || cursor < q.events.length) {
    if (cursor < q.events.length) { drain(); continue; }
    await tick();
    drain();
  }
  clearInterval(heartbeat);
  res.end();
}

// ─── GET /recent ──────────────────────────────────────────────────────────

async function getRecentHandler(_req: Request, res: Response): Promise<void> {
  const { listRecentUberRecon } = await import('./uber-audit-store.js');
  const rows = await listRecentUberRecon(50);
  res.json({ rows });
}

// ═══════════════════════════════════════════════════════════════════════════
// Ledger handlers — operator dashboard
// ═══════════════════════════════════════════════════════════════════════════

async function getLedgerHandler(_req: Request, res: Response): Promise<void> {
  const { getLedgerBoard, promoteExpiredToReady } = await import('./uber-ledger.js');
  // Cheap auto-promote on every dashboard load: any `expected` row whose
  // settlement date has passed becomes `ready`. Idempotent — only updates
  // rows that actually need to move. Means the dashboard always reflects
  // current truth without requiring the operator to click Refresh first.
  try { await promoteExpiredToReady(); } catch (err) {
    console.warn(`[uber-routes] auto-promote on GET /ledger failed (non-fatal): ${String(err)}`);
  }
  const board = await getLedgerBoard();
  // Order matters in the UI — operator-attention states first.
  res.json({
    board: {
      escalated: board.escalated,
      failed:    board.failed,
      running:   board.running,
      ready:     board.ready,
      expected:  board.expected,
      approved:  board.approved,
    },
    counts: {
      escalated: board.escalated.length,
      failed:    board.failed.length,
      running:   board.running.length,
      ready:     board.ready.length,
      expected:  board.expected.length,
      approved:  board.approved.length,
      total:     Object.values(board).reduce((s, arr) => s + arr.length, 0),
    },
  });
}

/** The morning button: run every `ready` row in the ledger. */
async function postRunReadyHandler(req: Request, res: Response): Promise<void> {
  const { listLedger } = await import('./uber-ledger.js');
  const { populateUberLedger } = await import('./uber-ledger-seeder.js');

  // One-button semantics — populate + promote BEFORE reading ready rows.
  // This is what makes the "Run All Ready" button a complete operation
  // even if the ledger hasn't been refreshed today. populateUberLedger
  // is idempotent: ensures rows exist for last N weeks × every mapped
  // location, then promotes any expired `expected` rows to `ready`.
  // Cost: ~32 Mongo findOnes for 8 locations × 4 weeks; most no-op after
  // the first run of the day.
  try {
    const popResult = await populateUberLedger({});
    console.log(`[uber-routes] run-ready auto-populate: ${popResult.rowsEnsured} new, ${popResult.rowsPromoted} promoted`);
  } catch (err) {
    // Populate failing shouldn't block already-ready rows from running.
    // Log and continue — the ready set we're about to read is still valid
    // for whatever's already in the ledger.
    console.warn(`[uber-routes] auto-populate on run-ready failed (non-fatal): ${String(err)}`);
  }

  const readyRows = await listLedger({ state: 'ready', limit: 100 });
  if (readyRows.length === 0) {
    res.json({ runs: [], message: 'No ledger rows in `ready` state. Either nothing has settled yet or everything is already approved/escalated. POST /api/uber-reconciliation/admin/populate-ledger to refresh.' });
    return;
  }

  const user = (req as any).session?.user ?? { userId: 'system', name: 'system', email: 'system@cao' };
  const userPayload = { userId: user.userId, userName: user.name ?? '', userEmail: user.email ?? '' };

  // Group by pay period — typically all `ready` rows are the same period,
  // but if multiple periods are simultaneously ready we batch them.
  const byPeriod = new Map<string, typeof readyRows>();
  for (const row of readyRows) {
    const key = `${row.payPeriodStart}..${row.payPeriodEnd}`;
    if (!byPeriod.has(key)) byPeriod.set(key, []);
    byPeriod.get(key)!.push(row);
  }

  const allRuns: Array<{ runId: string; locationCode: string }> = [];
  for (const rows of byPeriod.values()) {
    const period = { payPeriodStart: rows[0].payPeriodStart, payPeriodEnd: rows[0].payPeriodEnd };
    const runs = rows.map(r => ({ runId: randomUUID(), locationCode: r.locationCode }));
    allRuns.push(...runs);
    void executeRunsSequentially({
      runs,
      payPeriodStart: period.payPeriodStart,
      payPeriodEnd:   period.payPeriodEnd,
      user:           userPayload,
      source:         'operator',
    });
  }

  res.json({ runs: allRuns, readyRowCount: readyRows.length });
}

async function postRequeueHandler(req: Request, res: Response): Promise<void> {
  const { operatorReQueue } = await import('./uber-ledger.js');
  const { locationCode, payPeriodStart, operatorNote } = (req.body ?? {}) as {
    locationCode?: string; payPeriodStart?: string; operatorNote?: string;
  };
  if (!locationCode || !payPeriodStart) {
    res.status(400).json({ error: 'locationCode + payPeriodStart required' });
    return;
  }
  const result = await operatorReQueue({ locationCode, payPeriodStart, operatorNote });
  if (!result.ok) {
    res.status(409).json({ error: result.reason, row: result.row });
    return;
  }
  res.json({ row: result.row });
}

async function postMarkApprovedHandler(req: Request, res: Response): Promise<void> {
  const { operatorMarkApproved } = await import('./uber-ledger.js');
  const { locationCode, payPeriodStart, bdNumber, operatorNote } = (req.body ?? {}) as {
    locationCode?: string; payPeriodStart?: string; bdNumber?: string; operatorNote?: string;
  };
  if (!locationCode || !payPeriodStart || !bdNumber || !operatorNote) {
    res.status(400).json({ error: 'locationCode + payPeriodStart + bdNumber + operatorNote required' });
    return;
  }
  const result = await operatorMarkApproved({ locationCode, payPeriodStart, bdNumber, operatorNote });
  if (!result.ok) {
    res.status(409).json({ error: result.reason, row: result.row });
    return;
  }
  res.json({ row: result.row });
}

// ═══════════════════════════════════════════════════════════════════════════
// Admin handlers
// ═══════════════════════════════════════════════════════════════════════════

async function postUpsertMappingHandler(req: Request, res: Response): Promise<void> {
  const { upsertStoreTriple } = await import('./uber-store-mapping.js');
  const body = (req.body ?? {}) as {
    locationCode?:        string;
    uemStoreId?:          string;
    uemStoreName?:        string;
    r365Location?:        string;
    r365CheckingAccount?: string;
  };
  const required: (keyof typeof body)[] = ['locationCode', 'uemStoreId', 'uemStoreName', 'r365Location', 'r365CheckingAccount'];
  for (const k of required) {
    if (typeof body[k] !== 'string' || !body[k]) {
      res.status(400).json({ error: `Missing required field: ${k}` });
      return;
    }
  }
  await upsertStoreTriple({
    locationCode:        body.locationCode!,
    uemStoreId:          body.uemStoreId!,
    uemStoreName:        body.uemStoreName!,
    r365Location:        body.r365Location!,
    r365CheckingAccount: body.r365CheckingAccount!,
    lastVerifiedAt:      new Date(),
  });
  res.json({ ok: true, locationCode: body.locationCode });
}

async function postPopulateLedgerHandler(req: Request, res: Response): Promise<void> {
  const { populateUberLedger } = await import('./uber-ledger-seeder.js');
  const body = (req.body ?? {}) as { lookbackWeeks?: number; onlyLocation?: string };
  const result = await populateUberLedger({
    lookbackWeeks: typeof body.lookbackWeeks === 'number' ? body.lookbackWeeks : undefined,
    onlyLocation:  typeof body.onlyLocation === 'string'  ? body.onlyLocation  : undefined,
  });
  res.json(result);
}

/** The "one curl proves the stack is wired" route. Seeds Quail Roost
 *  mapping if absent, ensures a ledger row, runs the graph with simulated
 *  drivers, returns the full result + node events + final ledger state. */
async function postSmokeHandler(req: Request, res: Response): Promise<void> {
  const { upsertStoreTriple, lookupStoreTriple } = await import('./uber-store-mapping.js');
  const { ensureLedgerRow, transitionLedger, getLedgerRow } = await import('./uber-ledger.js');
  const { SimulatedUemDriver }     = await import('./uber-uem-driver.js');
  const { SimulatedR365BdDriver }  = await import('./uber-r365-bd-driver.js');
  const { runUberCommitGraph }     = await import('./uber-commit-graph.js');

  const QUAIL_LOCATION_CODE = '21 - Quail Roost';
  const PERIOD_START        = '2026-05-04';
  const PERIOD_END          = '2026-05-10';
  const SETTLEMENT          = '2026-05-12';

  // 1. Seed canonical Quail Roost mapping if absent.
  const existing = await lookupStoreTriple(QUAIL_LOCATION_CODE);
  let mappingAction: 'existed' | 'seeded' | 'refreshed';
  if (existing.status === 'fresh') {
    mappingAction = 'existed';
  } else {
    await upsertStoreTriple({
      locationCode:        QUAIL_LOCATION_CODE,
      uemStoreId:          'quail-roost-uem-id',                            // matches Simulated fixture
      uemStoreName:        'CAO Bakery & Cafe (Quail Roost)',
      r365Location:        QUAIL_LOCATION_CODE,
      r365CheckingAccount: '14033 - Quail Roost -1813',
      lastVerifiedAt:      new Date(),
    });
    mappingAction = existing.status === 'missing' ? 'seeded' : 'refreshed';
  }

  // 2. Ensure ledger row exists; advance to `ready` if currently `expected`.
  await ensureLedgerRow({
    locationCode:           QUAIL_LOCATION_CODE,
    payPeriodStart:         PERIOD_START,
    payPeriodEnd:           PERIOD_END,
    expectedSettlementDate: SETTLEMENT,
  });
  const beforeRun = await getLedgerRow(QUAIL_LOCATION_CODE, PERIOD_START);
  if (beforeRun?.state === 'expected') {
    await transitionLedger({
      locationCode:   QUAIL_LOCATION_CODE,
      payPeriodStart: PERIOD_START,
      fromState:      'expected',
      toState:        'ready',
    });
  } else if (beforeRun?.state === 'approved') {
    // Smoke is idempotent at the ledger level — won't re-run an approved
    // row. Caller can DELETE the ledger row in mongosh to force a re-smoke.
    res.json({
      mappingAction,
      ledgerBefore: beforeRun,
      smokeSkipped: 'ledger row is already approved; nothing to run. delete the row in mongosh to force re-smoke.',
    });
    return;
  } else if (beforeRun?.state === 'escalated' || beforeRun?.state === 'failed') {
    // Re-queue first so transition ready → running can succeed.
    await transitionLedger({
      locationCode:   QUAIL_LOCATION_CODE,
      payPeriodStart: PERIOD_START,
      fromState:      beforeRun.state,
      toState:        'ready',
    });
  }

  // 3. Run the graph with simulated drivers.
  const sink = makeScreenshotSink();
  const user = (req as any).session?.user ?? { userId: 'smoke', name: 'smoke', email: 'smoke@cao' };
  const nodeEvents: any[] = [];
  const runId = randomUUID();
  const result = await runUberCommitGraph({
    runId,
    locationCode:   QUAIL_LOCATION_CODE,
    payPeriodStart: PERIOD_START,
    payPeriodEnd:   PERIOD_END,
    user:           { userId: user.userId, userName: user.name ?? '', userEmail: user.email ?? '' },
    source:         'operator',
    uemDriver:      new SimulatedUemDriver(),
    r365Driver:     new SimulatedR365BdDriver(),
    sink,
    onNodeEvent:    (ev) => nodeEvents.push(ev),
  });

  // 4. Read back final state for the response.
  const afterRun = await getLedgerRow(QUAIL_LOCATION_CODE, PERIOD_START);

  res.json({
    mappingAction,
    ledgerBefore: beforeRun,
    ledgerAfter:  afterRun,
    graphResult:  result,
    nodeEvents,
    smokeOk:      result.outcome === 'approved' && afterRun?.state === 'approved',
  });
}

// ─── Core: sequential execution of N runs ──────────────────────────────────

interface ExecuteRunsArgs {
  runs:           Array<{ runId: string; locationCode: string }>;
  payPeriodStart: string;
  payPeriodEnd:   string;
  user:           { userId: string; userName: string; userEmail: string };
  source:         'cron' | 'operator' | 'replay';
}

async function executeRunsSequentially(args: ExecuteRunsArgs): Promise<void> {
  const sink = makeScreenshotSink();
  const mode = (process.env.UBER_RECON_R365_DRIVER || 'not-implemented').toLowerCase();
  const useLive = mode === 'live';

  // For 'live' mode: one shared browser across all runs (serialized via
  // withR365Lock). For 'simulated' and 'not-implemented': no browser at all.
  await withR365Lock(`uber-recon sweep [${args.runs.length} runs]`, async () => {
    if (useLive) {
      const browser = await chromium.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
      });
      try {
        const context = await browser.newContext({
          viewport:  { width: 1440, height: 900 },
          userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        });
        for (const r of args.runs) {
          const page = await context.newPage();
          try {
            const uemDriver  = new PlaywrightVisionUemDriver({ page });
            const r365Driver = new PlaywrightVisionR365BdDriver({ page });
            await runOne({
              ...args,
              run: r,
              uemDriver,
              r365Driver,
              sink,
            });
          } finally {
            await page.close().catch(() => {});
          }
        }
      } finally {
        await browser.close().catch(() => {});
      }
    } else {
      // Simulated / not-implemented — no browser.
      for (const r of args.runs) {
        const uemDriver: UemDriver  = mode === 'simulated' ? new SimulatedUemDriver()     : new NotImplementedUemDriver();
        const r365Driver: R365BdDriver = mode === 'simulated' ? new SimulatedR365BdDriver() : new NotImplementedR365BdDriver();
        await runOne({ ...args, run: r, uemDriver, r365Driver, sink });
      }
    }
  });
}

async function runOne(args: ExecuteRunsArgs & {
  run:        { runId: string; locationCode: string };
  uemDriver:  UemDriver;
  r365Driver: R365BdDriver;
  sink:       ReturnType<typeof makeScreenshotSink>;
}): Promise<void> {
  const { run, payPeriodStart, payPeriodEnd, user, source, uemDriver, r365Driver, sink } = args;
  try {
    const result = await runUberCommitGraph({
      runId:          run.runId,
      locationCode:   run.locationCode,
      payPeriodStart,
      payPeriodEnd,
      user,
      source,
      uemDriver,
      r365Driver,
      sink,
      onNodeEvent:    ev => pushEvent(run.runId, ev),
    });
    pushResult(run.runId, result);
    console.log(`[uber-recon] ${run.locationCode} ${payPeriodStart}..${payPeriodEnd}: ${result.outcome} (${result.reasonCode ?? '—'})`);
  } catch (err: any) {
    const failResult: UberReconResult = {
      runId:      run.runId,
      outcome:    'refused',
      reasonCode: 'unexpected_error',
      reason:     `top-level throw: ${err?.message ?? err}`,
      bdNumber:   null,
      diffAmount: null,
      durationMs: 0,
    };
    pushResult(run.runId, failResult);
    console.error(`[uber-recon] ${run.locationCode}: top-level threw —`, err);
  }
}

// ─── Pay-period date math ──────────────────────────────────────────────────

interface ResolvedPeriod { payPeriodStart: string; payPeriodEnd: string; }

function resolvePayPeriod(body: RunRequestBody): ResolvedPeriod | { error: string } {
  if (body.payPeriodStart && body.payPeriodEnd) {
    return { payPeriodStart: body.payPeriodStart, payPeriodEnd: body.payPeriodEnd };
  }
  if (body.payPeriodStart && !body.payPeriodEnd) {
    const start = parseISO(body.payPeriodStart);
    if (!start) return { error: `invalid payPeriodStart: ${body.payPeriodStart}` };
    const end = addDays(start, 6);
    return { payPeriodStart: body.payPeriodStart, payPeriodEnd: toISO(end) };
  }
  return computeLastCompletedPayPeriod();
}

function computeLastCompletedPayPeriod(): ResolvedPeriod {
  // Most-recent Mon→Sun that has fully closed. "Today" is in some
  // pay period; if today is Mon→Sun w/in that, last completed period
  // ended the prior Sunday.
  const now    = new Date();
  const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dow    = todayUtc.getUTCDay();                 // 0=Sun, 1=Mon…
  const daysBackToLastSunday = dow === 0 ? 7 : dow;    // step back into the last Sun.
  const lastSunday = addDays(todayUtc, -daysBackToLastSunday);
  const lastMonday = addDays(lastSunday, -6);
  return {
    payPeriodStart: toISO(lastMonday),
    payPeriodEnd:   toISO(lastSunday),
  };
}

function parseISO(s: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isFinite(d.getTime()) ? d : null;
}
function addDays(d: Date, n: number): Date {
  const out = new Date(d);
  out.setUTCDate(out.getUTCDate() + n);
  return out;
}
function toISO(d: Date): string {
  return d.toISOString().slice(0, 10);
}

// ─── Test hooks ───────────────────────────────────────────────────────────

export const __internal = {
  computeLastCompletedPayPeriod,
  resolvePayPeriod,
  getQueue,
};
