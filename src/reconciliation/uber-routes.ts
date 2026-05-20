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
import { runUberCommitGraph, runUberPlanPreview } from './uber-commit-graph.js';
import {
  PlaywrightVisionUemDriver,
  NotImplementedUemDriver,
  type UemDriver,
} from './uber-uem-driver.js';
import {
  PlaywrightVisionR365BdDriver,
  DryRunR365BdDriver,
  NotImplementedR365BdDriver,
  type R365BdDriver,
} from './uber-r365-bd-driver.js';
import { loadUemStorageState, UemStorageStateError } from './uem-login.js';
import {
  getUemStorageStateStatus,
  saveUemStorageState,
  deleteUemStorageState,
} from './uber-uem-state-store.js';
import { loadR365StorageState, R365StorageStateError } from './r365-login.js';
import {
  getR365StorageStateStatus,
  saveR365StorageState,
  deleteR365StorageState,
} from './uber-r365-state-store.js';
import {
  startUemLogin,
  continueUemLogin,
  cancelUemLogin,
  peekUemLogin,
} from './uem-interactive-login.js';
import { storeMappingCol, getStoreMappingCount, seedDefaultCaoMappings } from './uber-store-mapping.js';
import type { NodeEvent, UberReconResult } from './uber-commit-types.js';

// ─── Browser-launch retry loop ─────────────────────────────────────────────
//
// `chromium.launch` on Cloud Run intermittently hangs past Playwright's 180s
// internal timeout. Observed on 2026-05-17:
//   - 09:42:54  bakery-poller       — browserType.launch: Timeout 180000ms
//   - 09:49:07  uber-recon Hollywood — browserType.launch: Timeout 180000ms
//   - other earlier runs same day succeeded in ~50-80s
//
// The infra flake is bimodal: launch either lands in <2 min or never. Each
// failed attempt is therefore a wasted ~3 min if we don't retry. This helper
// gives the Uber recon sweep up to 3 attempts before refusing the run, which
// is the difference between "infra flake silently kills our run" and "infra
// flake is paid for with a few minutes of latency."
//
// Bounded: 3 attempts × 180s = 9 min worst case, with 2s + 5s backoff
// between failures. No exponential growth — each attempt is full-budget.

// Reap stray chromium processes + Playwright profile directories that the
// previous failed launch left behind. node:20-slim has no procps (no pkill),
// so we enumerate /proc natively. Cheap (~50ms) and lossless — only kills
// processes whose cmdline matches chrome-headless-shell/chromium.
//
// Evidence: instance d923d1f4 on 2026-05-17 accumulated 9 browser-launch
// failures over 7.5 hours on a single Cloud Run instance. Logs show chromium
// child processes continued emitting stderr AFTER Playwright's launch threw,
// meaning Playwright's own cleanup missed them. The leak is what makes the
// next launch on the same instance time out too. Reaping between retries
// breaks the chain.

async function reapStrayChromium(label: string): Promise<void> {
  // 1) Kill stray chromium processes
  try {
    const { readdirSync, readFileSync } = await import('fs');
    const pids = readdirSync('/proc').filter(n => /^\d+$/.test(n));
    let killed = 0;
    for (const pid of pids) {
      try {
        const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
        if (/chrome-headless-shell|chromium/.test(cmdline)) {
          try {
            process.kill(Number(pid), 'SIGKILL');
            killed++;
          } catch { /* process already gone */ }
        }
      } catch { /* pid disappeared between readdir and readFile */ }
    }
    if (killed > 0) console.log(`[${label}] reaped ${killed} stray chromium process(es)`);
  } catch (err: any) {
    console.warn(`[${label}] chromium process reap failed (non-fatal): ${err?.message ?? err}`);
  }

  // 2) Remove leftover Playwright profile directories (/tmp/playwright_chromiumdev_profile-*)
  try {
    const { readdirSync, rmSync } = await import('fs');
    const dirs = readdirSync('/tmp').filter(n => n.startsWith('playwright_chromiumdev_profile-'));
    for (const d of dirs) {
      try { rmSync(`/tmp/${d}`, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    if (dirs.length > 0) console.log(`[${label}] removed ${dirs.length} stale profile dir(s)`);
  } catch (err: any) {
    console.warn(`[${label}] profile dir cleanup failed (non-fatal): ${err?.message ?? err}`);
  }
}

async function launchBrowserWithRetry(opts: {
  args:                 string[];
  maxAttempts?:         number;
  perAttemptTimeoutMs?: number;
  label?:               string;
}): Promise<import('playwright').Browser> {
  const maxAttempts = opts.maxAttempts        ?? 3;
  const timeout     = opts.perAttemptTimeoutMs ?? 180_000;
  const label       = opts.label              ?? 'launch';
  const errors: string[] = [];
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const t0 = Date.now();
    console.log(`[${label}] chromium.launch attempt ${attempt}/${maxAttempts} (timeout=${timeout}ms)`);
    try {
      const browser = await chromium.launch({
        headless: true,
        args:     opts.args,
        timeout,
      });
      const elapsed = Date.now() - t0;
      console.log(`[${label}] chromium.launch OK on attempt ${attempt} (${elapsed}ms)`);
      return browser;
    } catch (err: any) {
      const elapsed = Date.now() - t0;
      const msg = String(err?.message ?? err).slice(0, 200);
      errors.push(`attempt ${attempt} (${elapsed}ms): ${msg}`);
      console.warn(`[${label}] chromium.launch attempt ${attempt}/${maxAttempts} FAILED in ${elapsed}ms: ${msg}`);
      if (attempt < maxAttempts) {
        // Reap stray chromium processes + profile dirs from the failed attempt
        // BEFORE backing off. The backoff gives the OS time to actually reclaim
        // the resources the reap freed.
        await reapStrayChromium(label);
        const backoffMs = attempt === 1 ? 2_000 : 5_000;
        console.warn(`[${label}] backing off ${backoffMs}ms before retry…`);
        await new Promise(r => setTimeout(r, backoffMs));
      }
    }
  }
  throw new Error(`chromium.launch failed after ${maxAttempts} attempts:\n${errors.join('\n')}`);
}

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
  requireSessionUser:     RequestHandler;
  /** Accepts EITHER a logged-in session OR a valid CAO Uber Bridge bearer
   *  token (the Chrome extension). Used on the upload + ingest routes the
   *  extension calls from chrome-extension:// origin where session cookies
   *  don't attach. */
  requireSessionOrBearer: RequestHandler;
}

export function registerUberRoutes(app: Application, deps: UberRoutesDeps): void {
  // Core graph triggers + observation.
  app.post('/api/uber-reconciliation/run',                deps.requireSessionUser, postRunHandler);
  app.get( '/api/uber-reconciliation/stream',                                      getStreamHandler);
  app.post('/api/uber-reconciliation/cron',                                        postCronHandler);
  app.post('/api/uber-reconciliation/admin/run-one',                               postRunOneHandler);
  app.post('/api/uber-reconciliation/admin/clear-bd-number',                       postClearBdNumberHandler);
  app.post('/api/uber-reconciliation/admin/upsert-mapping-token',                  postUpsertMappingTokenHandler);
  app.post('/api/uber-reconciliation/admin/void-audit',                            postVoidAuditHandler);
  // Token-auth one-shot: drives the vision agent through R365's Location +
  // Checking Account Kendo dropdowns once per name in the request body,
  // captures every visible option, returns them. Operator (or this Claude
  // session) feeds the result into /admin/upsert-mapping-token to replace
  // PLACEHOLDER `cao_store_mapping` fields with real R365 codes.
  app.post('/api/uber-reconciliation/admin/discover-r365-mappings',                postDiscoverR365MappingsHandler);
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
  // Read-only diagnostic. Returns row counts + a sample row from each of
  // the four collections this feature touches. Used when the operator
  // reports "ledger is empty after a successful ingest" — distinguishes
  // "data isn't where we expect" from "data simply isn't there".
  app.get( '/api/uber-reconciliation/admin/state',          deps.requireSessionUser, getAdminStateHandler);
  // Explicit one-shot — renames `?? - X` placeholder rows to canonical
  // R365 codes. Also runs implicitly on GET /ledger.
  app.post('/api/uber-reconciliation/admin/repair-placeholder-mappings',
                                                            deps.requireSessionUser, postRepairPlaceholderMappingsHandler);
  // Clears refused-with-driver-not-configured previews + the CSV ingest
  // audit collection. After this runs, the operator can re-drop the same
  // CSV and the ingest will repopulate planned previews from scratch.
  app.post('/api/uber-reconciliation/admin/reset-bad-previews',
                                                            deps.requireSessionUser, postResetBadPreviewsHandler);
  // Fires the R365 BD scan LangGraph. Refreshes the existing-BD cache
  // that gate_existing_bd_in_r365 + the dashboard read. Idempotent via
  // the 10-minute cache TTL unless force=true is passed.
  app.post('/api/uber-reconciliation/admin/scan-r365-bds',
                                                            deps.requireSessionUser, postScanR365BdsHandler);
  // Hard purge — wipes uber_reconciliation_ledger + uber_csv_ingest_audit.
  // Preserves cao_store_mapping (the canonical R365 codes from the repair).
  // After a purge the dashboard is empty until the operator drops a CSV.
  app.post('/api/uber-reconciliation/admin/purge-ledger',
                                                            deps.requireSessionUser, postPurgeLedgerHandler);

  // UEM storage-state — the "login" surface. Three flavors:
  //  * Interactive login (preferred): operator types email/password in the
  //    UI; server drives Playwright; 2FA + CAPTCHA pass through to UI.
  //  * Direct upload (fallback for advanced operators): operator runs
  //    scripts/login-uem.ts locally and uploads the resulting JSON.
  // Both end up persisting the same Mongo doc.
  app.get( '/api/uber-reconciliation/storage-state/status',     deps.requireSessionUser,     getStorageStateStatusHandler);
  // upload accepts either session OR bearer token so the Chrome extension
  // can POST cookies from its background service worker.
  app.post('/api/uber-reconciliation/storage-state/upload',     deps.requireSessionOrBearer, postStorageStateUploadHandler);
  app.post('/api/uber-reconciliation/storage-state/disconnect', deps.requireSessionUser,     postStorageStateDisconnectHandler);
  // R365 — parallel triple. Same shape, different domain
  // (caobakerycafe.restaurant365.com). Status is read-only; upload
  // accepts session OR bearer (operator can curl from a script). Disconnect
  // is session-only because it's destructive.
  app.get( '/api/uber-reconciliation/r365-storage-state/status',     deps.requireSessionUser,     getR365StorageStateStatusHandler);
  app.post('/api/uber-reconciliation/r365-storage-state/upload',     deps.requireSessionOrBearer, postR365StorageStateUploadHandler);
  app.post('/api/uber-reconciliation/r365-storage-state/disconnect', deps.requireSessionUser,     postR365StorageStateDisconnectHandler);
  app.post('/api/uber-reconciliation/storage-state/login-start',    deps.requireSessionUser, postLoginStartHandler);
  app.post('/api/uber-reconciliation/storage-state/login-continue', deps.requireSessionUser, postLoginContinueHandler);
  app.post('/api/uber-reconciliation/storage-state/login-cancel',   deps.requireSessionUser, postLoginCancelHandler);
  app.get( '/api/uber-reconciliation/storage-state/login-peek',     deps.requireSessionUser, getLoginPeekHandler);

  // Auto-seed cao_store_mapping if empty (post-login bootstrap).
  app.post('/api/uber-reconciliation/admin/auto-seed-if-empty',  deps.requireSessionUser, postAutoSeedHandler);
  // Preview every ready ledger row in the background (post-login fan-out).
  app.post('/api/uber-reconciliation/ledger/preview-all-ready',  deps.requireSessionUser, postPreviewAllReadyHandler);
  app.get( '/api/uber-reconciliation/ledger/preview-all-ready/status', deps.requireSessionUser, getPreviewAllReadyStatusHandler);

  // Operator reject — terminal-with-note transition off ready/escalated/failed.
  app.post('/api/uber-reconciliation/ledger/reject',          deps.requireSessionUser, postRejectHandler);

  // Preview — run the read-only nodes of the LangGraph and persist the plan
  // to the ledger row. UI calls this to render the proposed Bank Deposit
  // line-items BEFORE the operator clicks Approve.
  app.post('/api/uber-reconciliation/ledger/preview',         deps.requireSessionUser, postPreviewHandler);

  // CSV ingest — operator drops the UEM "order-detail" export onto the
  // dashboard; server parses, aggregates per (location, pay period),
  // auto-discovers unmapped locations, and persists each aggregate as a
  // ledger preview so the transaction cards fill in immediately.
  app.post('/api/uber-reconciliation/payouts/upload-csv',     deps.requireSessionUser, postUploadCsvHandler);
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

// ─── POST /admin/run-one ───────────────────────────────────────────────────
//
// Operator-loop trigger — fires ONE (locationCode, payPeriod) reconciliation
// without a browser session. Auth: `x-admin-token` header must match the
// `UBER_RECON_ADMIN_TOKEN` env var. Lets the Claude session drive its own
// monitor-and-fix loop without needing Travis to click Approve each cycle.
//
// Body: { locationCode: string, payPeriodStart?: string }
// (payPeriodStart defaults to the last completed Mon→Sun period.)
async function postRunOneHandler(req: Request, res: Response): Promise<void> {
  const expected = process.env.UBER_RECON_ADMIN_TOKEN;
  const presented = req.header('x-admin-token');
  if (!expected || !presented || expected !== presented) {
    res.status(401).json({ error: 'invalid admin token' });
    return;
  }

  const body = (req.body ?? {}) as { locationCode?: string; payPeriodStart?: string };
  if (!body.locationCode) {
    res.status(400).json({ error: 'locationCode required' });
    return;
  }

  const period = resolvePayPeriod({ payPeriodStart: body.payPeriodStart });
  if ('error' in period) {
    res.status(400).json({ error: period.error });
    return;
  }

  const runId = randomUUID();
  const runs = [{ runId, locationCode: body.locationCode }];

  res.json({
    runs,
    payPeriodStart: period.payPeriodStart,
    payPeriodEnd:   period.payPeriodEnd,
  });

  void executeRunsSequentially({
    runs,
    payPeriodStart: period.payPeriodStart,
    payPeriodEnd:   period.payPeriodEnd,
    user:           { userId: 'admin-token', userName: 'admin', userEmail: 'admin@cao' },
    source:         'operator',
  });
}

// ─── POST /admin/clear-bd-number ───────────────────────────────────────────
//
// Reset a ledger row's bdNumber so gate_ledger_state stops refusing with
// `bd_already_exists`. The gate refuses when bdNumber is set on a non-
// approved row (partial-failure indicator). In dry-run testing the
// bdNumber gets written from a previous open_bd that never committed —
// R365 may or may not have persisted that draft. This endpoint clears
// the field and resets state to 'ready' so the next admin/run-one can
// proceed. Auth: x-admin-token. NOT for production use — operator should
// use the dashboard's manual unapprove + requeue flow.
//
// Body: { locationCode: string, payPeriodStart: string }
async function postClearBdNumberHandler(req: Request, res: Response): Promise<void> {
  const expected = process.env.UBER_RECON_ADMIN_TOKEN;
  const presented = req.header('x-admin-token');
  if (!expected || !presented || expected !== presented) {
    res.status(401).json({ error: 'invalid admin token' });
    return;
  }
  const body = (req.body ?? {}) as { locationCode?: string; payPeriodStart?: string };
  if (!body.locationCode || !body.payPeriodStart) {
    res.status(400).json({ error: 'locationCode + payPeriodStart required' });
    return;
  }
  try {
    const { uberLedgerCol } = await import('./uber-ledger.js');
    const col = await uberLedgerCol();
    const r = await col.updateOne(
      { locationCode: body.locationCode, payPeriodStart: body.payPeriodStart },
      { $set: { bdNumber: null, state: 'ready', lastReasonCode: null, lastReason: null }, $unset: { bdId: '' } },
    );
    console.log(`[uber-routes] clear-bd-number for ${body.locationCode}:${body.payPeriodStart} matched=${r.matchedCount} modified=${r.modifiedCount}`);
    res.json({ matched: r.matchedCount, modified: r.modifiedCount });
  } catch (err: any) {
    res.status(500).json({ error: err?.message ?? String(err) });
  }
}

// ─── POST /admin/upsert-mapping-token ─────────────────────────────────────
//
// Same as /admin/store-mapping but auth'd via x-admin-token so we can fix
// placeholder mappings without a browser session. Useful when the
// auto-seeded `?? - X -PLACEHOLDER` rows need to be replaced with real
// R365 values from outside the dashboard.
async function postUpsertMappingTokenHandler(req: Request, res: Response): Promise<void> {
  const expected = process.env.UBER_RECON_ADMIN_TOKEN;
  const presented = req.header('x-admin-token');
  if (!expected || !presented || expected !== presented) {
    res.status(401).json({ error: 'invalid admin token' });
    return;
  }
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
  try {
    const { upsertStoreTriple } = await import('./uber-store-mapping.js');
    await upsertStoreTriple({
      locationCode:        body.locationCode!,
      uemStoreId:          body.uemStoreId!,
      uemStoreName:        body.uemStoreName!,
      r365Location:        body.r365Location!,
      r365CheckingAccount: body.r365CheckingAccount!,
      lastVerifiedAt:      new Date(),
    });
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err?.message ?? String(err) });
  }
}

// ─── POST /admin/void-audit ────────────────────────────────────────────────
//
// Void the prior approved reconciliation audit entries for a (locationCode,
// payPeriod) so gate_ledger_state stops refusing with
// `already_synced_per_audit`. The audit collection
// `uber_reconciliation_events` records every reconciliation outcome; once
// a prior run completes with outcome='approved' the gate refuses the next
// run to prevent duplicate BD posts. After a dry-run that recorded
// outcome='approved' (without actually posting to R365) the operator
// needs to void those audit entries before a live re-run can proceed.
// Auth: x-admin-token. NOT for production routine use.
//
// Body: { locationCode: string, payPeriodStart: string }
async function postVoidAuditHandler(req: Request, res: Response): Promise<void> {
  const expected = process.env.UBER_RECON_ADMIN_TOKEN;
  const presented = req.header('x-admin-token');
  if (!expected || !presented || expected !== presented) {
    res.status(401).json({ error: 'invalid admin token' });
    return;
  }
  const body = (req.body ?? {}) as { locationCode?: string; payPeriodStart?: string };
  if (!body.locationCode || !body.payPeriodStart) {
    res.status(400).json({ error: 'locationCode + payPeriodStart required' });
    return;
  }
  try {
    const { getDb } = await import('../db/mongo.js');
    const db = await getDb();
    const r = await db.collection('uber_reconciliation_events').updateMany(
      { locationCode: body.locationCode, payPeriodStart: body.payPeriodStart, outcome: 'approved' },
      { $set: { outcome: 'voided', voidedAt: new Date(), voidedReason: 'admin-token void for re-run' } },
    );
    console.log(`[uber-routes] void-audit for ${body.locationCode}:${body.payPeriodStart} matched=${r.matchedCount} modified=${r.modifiedCount}`);
    res.json({ matched: r.matchedCount, modified: r.modifiedCount });
  } catch (err: any) {
    res.status(500).json({ error: err?.message ?? String(err) });
  }
}

// ─── POST /admin/discover-r365-mappings ────────────────────────────────────
//
// Token-auth one-shot discovery flow. Launches Playwright, logs into R365,
// opens a single new Bank Deposit form, then for each requested location
// name drives the vision agent twice — once against the Location dropdown,
// once against the Checking Account dropdown — capturing every visible
// option for each. Closes the form WITHOUT saving so no draft BD is left
// behind.
//
// Body: { names: string[] } — the search fragments to filter each dropdown
//   by, e.g. ["Bird Road","Coral Way","Tampa"]. One fragment per location.
//   For best results pass the canonical R365 display name (which R365 will
//   substring-match) — for ambiguous prefixes (e.g. "Coral" returns both
//   Coral Way + Coral Gables) the agent reports every match and the caller
//   disambiguates after.
//
// Response: { results: { [name]: {
//     location:        { status, options: string[],  reason? },
//     checkingAccount: { status, options: string[],  reason? },
//   }}, durationMs, formUrl }
//
// Auth: `x-admin-token: <UBER_RECON_ADMIN_TOKEN>`.
async function postDiscoverR365MappingsHandler(req: Request, res: Response): Promise<void> {
  const expected  = process.env.UBER_RECON_ADMIN_TOKEN;
  const presented = req.header('x-admin-token');
  if (!expected || !presented || expected !== presented) {
    res.status(401).json({ error: 'invalid admin token' });
    return;
  }
  const body = (req.body ?? {}) as { names?: unknown };
  const names = Array.isArray(body.names) ? body.names.filter(n => typeof n === 'string' && n.trim().length > 0).map(n => String(n).trim()) : [];
  if (names.length === 0) {
    res.status(400).json({ error: 'body.names must be a non-empty string[]' });
    return;
  }
  const r365Mode = (process.env.UBER_RECON_R365_DRIVER || 'not-implemented').toLowerCase();
  if (r365Mode !== 'live') {
    res.status(400).json({ error: `UBER_RECON_R365_DRIVER=${r365Mode}; discovery needs 'live'.` });
    return;
  }

  const sink   = makeScreenshotSink();
  const runId  = randomUUID();
  const started = Date.now();
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  const results: Record<string, {
    location:        { status: string; options: string[]; reason?: string };
    checkingAccount: { status: string; options: string[]; reason?: string };
  }> = {};
  let formUrl = '';

  try {
    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
    });
    const context = await browser.newContext({
      viewport:  { width: 1440, height: 900 },
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    });
    const page = await context.newPage();
    const driver = new PlaywrightVisionR365BdDriver({ page, sink });

    console.log(`[discover-r365-mappings] runId=${runId} login start, ${names.length} names`);
    await driver.login();
    console.log(`[discover-r365-mappings] runId=${runId} login ok, opening BD form`);
    // We pass an arbitrary recognizable locationCode to satisfy the contract;
    // the form is never saved, so this value is cosmetic only.
    const bdRef = await driver.openBankDepositForm({ locationCode: 'DISCOVERY' });
    formUrl = bdRef.formUrl;
    console.log(`[discover-r365-mappings] runId=${runId} form open ${bdRef.bdNumber} ${formUrl.slice(0, 120)}`);

    const { runVisionDiscoverDropdown } = await import('./uber-vision-agents.js');
    for (const name of names) {
      // Use a SHORT filter fragment — typically the first word — to avoid
      // R365's Kendo filter being too restrictive (e.g. "Bird Road" with
      // both words may not match if R365 stores it as "Bird Road Cafe").
      const filter = name.split(/\s+/)[0]!;

      console.log(`[discover-r365-mappings] [${name}] discovering location options (filter="${filter}")`);
      const locOut = await runVisionDiscoverDropdown({
        page, field: 'location', filter, sink, runId: `${runId}-${name}-loc`,
      });
      console.log(`[discover-r365-mappings] [${name}] location ${locOut.status}: ${locOut.status === 'discovered' ? `${locOut.options.length} options` : locOut.reason}`);

      console.log(`[discover-r365-mappings] [${name}] discovering checking-account options (filter="${filter}")`);
      const acctOut = await runVisionDiscoverDropdown({
        page, field: 'checking-account', filter, sink, runId: `${runId}-${name}-acct`,
      });
      console.log(`[discover-r365-mappings] [${name}] checking-account ${acctOut.status}: ${acctOut.status === 'discovered' ? `${acctOut.options.length} options` : acctOut.reason}`);

      results[name] = {
        location:        locOut.status === 'discovered'
          ? { status: 'discovered', options: locOut.options }
          : { status: 'failed',     options: [], reason: locOut.reason },
        checkingAccount: acctOut.status === 'discovered'
          ? { status: 'discovered', options: acctOut.options }
          : { status: 'failed',     options: [], reason: acctOut.reason },
      };
    }

    await page.close().catch(() => {});
    const durationMs = Date.now() - started;
    console.log(`[discover-r365-mappings] runId=${runId} done in ${durationMs}ms`);
    res.json({ results, durationMs, formUrl, runId });
  } catch (err: any) {
    const durationMs = Date.now() - started;
    console.error(`[discover-r365-mappings] runId=${runId} failed after ${durationMs}ms:`, err);
    res.status(500).json({ error: String(err?.message ?? err), results, durationMs, runId });
  } finally {
    await browser?.close().catch(() => {});
  }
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
  // One-shot mapping repair. Renames any `?? - X` placeholder ledger
  // rows + store mappings to their canonical R365 codes. Idempotent —
  // if no placeholder rows exist, returns immediately. Safe to call on
  // every dashboard load; the inner query short-circuits with $regex.
  try {
    const { repairPlaceholderMappings } = await import('./uber-store-mapping.js');
    const r = await repairPlaceholderMappings();
    if (r.mappingsRepaired > 0 || r.ledgerRowsRepaired > 0) {
      console.log(`[uber-routes] mapping repair: ${r.mappingsRepaired} mapping(s), ${r.ledgerRowsRepaired} ledger row(s) renamed to canonical codes` +
        (r.remainingPlaceholders.length > 0 ? `; still unmapped: ${r.remainingPlaceholders.join(', ')}` : ''));
    }
  } catch (err) {
    console.warn(`[uber-routes] mapping repair on GET /ledger failed (non-fatal): ${String(err)}`);
  }
  const board = await getLedgerBoard();
  // Enrich every row with the existing-BD cache. Closes R-UBER-7: the
  // dashboard can now show a banner + disable the Approve button when
  // R365 already has a posted BD for the row's (location, settlement-date).
  // Cache read is one Mongo doc; cheap relative to the ledger query.
  let enrich:
    | ((rows: any[]) => Promise<any[]>)
    | null = null;
  try {
    const { enrichRowsWithExistingBd } = await import('./uber-r365-bd-cache.js');
    enrich = enrichRowsWithExistingBd as any;
  } catch { /* non-fatal */ }
  if (enrich) {
    for (const state of ['escalated','failed','running','ready','expected','approved'] as const) {
      board[state] = await enrich(board[state]) as any;
    }
  }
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

/** System-check route. Verifies the production prerequisites for running
 *  the Uber graph in live mode — env vars present, UEM storage state
 *  loadable, R365 login works, Mongo collections reachable. Does NOT
 *  run a reconciliation. Returns a structured report of what's wired
 *  vs missing. Replaces the previous simulated-data smoke route per
 *  Travis's 2026-05-15 directive (no fake paths in production). */
async function postPurgeLedgerHandler(_req: Request, res: Response): Promise<void> {
  try {
    const { getDb } = await import('../db/mongo.js');
    const db = await getDb();
    // Drop every row in the two collections that drive the drop-CSV flow.
    // cao_store_mapping is INTENTIONALLY preserved — those rows carry the
    // canonical R365 codes from the placeholder-repair migration.
    const ledgerCol = db.collection('uber_reconciliation_ledger');
    const auditCol  = db.collection('uber_csv_ingest_audit');
    const reconAuditCol = db.collection('uber_recon_audit');
    const [ledgerResult, auditResult, reconResult] = await Promise.all([
      ledgerCol.deleteMany({}),
      auditCol.deleteMany({}),
      reconAuditCol.deleteMany({}),
    ]);
    console.log(`[uber-routes] PURGE: ${ledgerResult.deletedCount} ledger, ${auditResult.deletedCount} ingest-audit, ${reconResult.deletedCount} recon-audit deleted`);
    res.json({
      ledgerRowsDeleted:      ledgerResult.deletedCount,
      ingestAuditDeleted:     auditResult.deletedCount,
      reconAuditDeleted:      reconResult.deletedCount,
      storeMappingsPreserved: await db.collection('cao_store_mapping').countDocuments({}),
      nextStep:               'Drop the UEM CSV onto the dashboard. The ingest graph will create fresh ledger rows with previewUberPayoutRaw populated.',
    });
  } catch (err: any) {
    res.status(500).json({ error: String(err?.message ?? err) });
  }
}

async function postScanR365BdsHandler(req: Request, res: Response): Promise<void> {
  const body  = (req.body ?? {}) as { force?: boolean; sinceISO?: string };
  const force = body.force === true;
  const sinceISO = typeof body.sinceISO === 'string' ? body.sinceISO : undefined;
  const r365Mode = (process.env.UBER_RECON_R365_DRIVER || 'not-implemented').toLowerCase();
  if (r365Mode !== 'live') {
    res.status(400).json({ error: `UBER_RECON_R365_DRIVER=${r365Mode}; scan needs 'live'.` });
    return;
  }

  // Cache-only short-circuit — avoid launching a browser when we can answer
  // from the existing cache.
  if (!force) {
    const { readR365BdCache } = await import('./uber-r365-bd-cache.js');
    const snap = await readR365BdCache().catch(() => null);
    if (snap?.fresh) {
      res.json({
        outcome:   'cached',
        bdsFound:  snap.bds.length,
        scannedAt: snap.scannedAt.toISOString(),
        ageMs:     snap.ageMs,
        fromCache: true,
      });
      return;
    }
  }

  // Live scan — launch a browser, login via DSS creds, run the scan graph.
  const sink   = makeScreenshotSink();
  const runId  = randomUUID();
  const { runUberR365BdScanGraph } = await import('./uber-r365-bd-scan-graph.js');
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  try {
    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
    });
    const context = await browser.newContext({
      viewport:  { width: 1440, height: 900 },
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    });
    const page = await context.newPage();
    const r365Driver: R365BdDriver = new PlaywrightVisionR365BdDriver({ page });
    const result = await runUberR365BdScanGraph({
      r365Driver, sink, sinceISO, force, runId,
    });
    await page.close().catch(() => {});
    res.json({
      outcome:   result.outcome,
      bdsFound:  result.bdsFound,
      scannedAt: result.scannedAt.toISOString(),
      durationMs: result.durationMs,
      fromCache:  result.fromCache,
      reasonCode: result.reasonCode,
      reason:     result.reason,
    });
  } catch (err: any) {
    console.error('[uber-routes] scan-r365-bds failed:', err);
    res.status(500).json({ error: String(err?.message ?? err) });
  } finally {
    await browser?.close().catch(() => {});
  }
}

async function postResetBadPreviewsHandler(_req: Request, res: Response): Promise<void> {
  try {
    const { getDb } = await import('../db/mongo.js');
    const db = await getDb();
    // 1. Null out preview fields on every row where the preview was refused
    //    because the driver wasn't configured. These previews are bogus —
    //    they were generated by preview-all-ready calling fetch_uber_payout
    //    on a NotImplementedUemDriver. The CSV-derived 'planned' preview
    //    they overwrote is what should be there.
    const ledgerCol = db.collection('uber_reconciliation_ledger');
    const previewsClearedResult = await ledgerCol.updateMany(
      { previewOutcome: 'refused', previewReasonCode: 'driver_not_configured' },
      {
        $set: {
          previewedAt:                null,
          previewUberTotalPayout:     null,
          previewSettlementDate:      null,
          previewToastInPeriodTotal:  null,
          previewAdjustments:         null,
          previewDepositTotal:        null,
          previewOutcome:             null,
          previewReasonCode:          null,
          previewReason:              null,
          updatedAt:                  new Date(),
        },
      },
    );
    // 2. Wipe the CSV ingest audit so re-dropping the same file re-runs
    //    the full pipeline. The audit is the only thing preventing a
    //    re-drop from working.
    const auditCol = db.collection('uber_csv_ingest_audit');
    const auditWipedResult = await auditCol.deleteMany({});
    res.json({
      previewsCleared:  previewsClearedResult.modifiedCount,
      auditRowsDeleted: auditWipedResult.deletedCount,
      nextStep:         'Re-drop the same UEM CSV. Dedupe is now disabled so the ingest will repopulate planned previews. Approve buttons will become enabled.',
    });
  } catch (err: any) {
    res.status(500).json({ error: String(err?.message ?? err) });
  }
}

async function postRepairPlaceholderMappingsHandler(_req: Request, res: Response): Promise<void> {
  try {
    const { repairPlaceholderMappings } = await import('./uber-store-mapping.js');
    const result = await repairPlaceholderMappings();
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: String(err?.message ?? err) });
  }
}

async function getAdminStateHandler(_req: Request, res: Response): Promise<void> {
  try {
    const { getDb } = await import('../db/mongo.js');
    const db = await getDb();
    // NB: the actual ledger collection is `uber_reconciliation_ledger`
    // (see src/reconciliation/uber-ledger.ts:40). We list both names —
    // if one is populated and the other isn't, that's a fork to fix.
    const collections = [
      'uber_csv_ingest_audit',
      'uber_reconciliation_ledger',
      'uber_ledger',
      'cao_store_mapping',
      'uber_recon_audit',
    ];
    const result: Record<string, any> = { dbName: db.databaseName };
    for (const name of collections) {
      const col = db.collection(name);
      const count = await col.countDocuments({});
      // Last 3 docs by updatedAt|lastSeenAt|createdAt — whichever exists.
      const sample = await col
        .find({})
        .sort({ updatedAt: -1, lastSeenAt: -1, createdAt: -1 })
        .limit(3)
        .toArray();
      // Mongo _id values may be Buffers or ObjectIds — coerce to string for JSON.
      const trimmed = sample.map(d => {
        const { _id, ...rest } = d;
        return { _id: String(_id), ...rest };
      });
      result[name] = { count, sample: trimmed };
    }
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: String(err?.message ?? err) });
  }
}

async function postSmokeHandler(_req: Request, res: Response): Promise<void> {
  const checks: Array<{ check: string; ok: boolean; detail: string }> = [];

  // 1. Driver env vars.
  const r365Mode = (process.env.UBER_RECON_R365_DRIVER || 'not-implemented').toLowerCase();
  const uemMode  = (process.env.UBER_RECON_UEM_DRIVER  || 'not-implemented').toLowerCase();
  const dryRun   = (process.env.UBER_RECON_DRY_RUN || '').toLowerCase() === 'true';
  checks.push({
    check:  'UBER_RECON_R365_DRIVER',
    ok:     r365Mode === 'live',
    detail: r365Mode === 'live' ? `live${dryRun ? ' (DRY_RUN)' : ''}` : `${r365Mode} — set to 'live' to run reconciliations`,
  });
  checks.push({
    check:  'UBER_RECON_UEM_DRIVER',
    ok:     uemMode === 'live',
    detail: uemMode === 'live' ? 'live' : `${uemMode} — set to 'live' to run reconciliations`,
  });

  // 2. R365 credentials.
  checks.push({
    check:  'R365_USERNAME / R365_PASSWORD',
    ok:     !!process.env.R365_USERNAME && !!process.env.R365_PASSWORD,
    detail: process.env.R365_USERNAME && process.env.R365_PASSWORD
      ? `present (username=${process.env.R365_USERNAME})`
      : 'MISSING — required for R365 login in live mode',
  });

  // 3. UEM storage state.
  try {
    const state = await loadUemStorageState();
    const uemCookies = state.cookies.filter(c => /(ubereats|uber)\.com$/i.test(c.domain));
    checks.push({
      check:  'UBER_UEM_STORAGE_STATE',
      ok:     uemCookies.length > 0,
      detail: `loaded ${state.cookies.length} cookies (${uemCookies.length} on uber.com / ubereats.com)`,
    });
  } catch (err: any) {
    checks.push({
      check:  'UBER_UEM_STORAGE_STATE',
      ok:     false,
      detail: `${err?.reasonCode ?? 'load_failed'} — ${err?.message ?? err}`,
    });
  }

  // 4. cao_store_mapping.
  try {
    const { storeMappingCol } = await import('./uber-store-mapping.js');
    const col = await storeMappingCol();
    const count = await col.countDocuments({});
    checks.push({
      check:  'cao_store_mapping',
      ok:     count > 0,
      detail: count > 0
        ? `${count} mapping(s) configured`
        : 'EMPTY — seed via POST /api/uber-reconciliation/admin/store-mapping or scripts/seed-uber-store-mapping.ts',
    });
  } catch (err: any) {
    checks.push({ check: 'cao_store_mapping', ok: false, detail: `mongo error: ${err?.message ?? err}` });
  }

  // 5. Ledger collection reachable.
  try {
    const { uberLedgerCol } = await import('./uber-ledger.js');
    const col = await uberLedgerCol();
    const count = await col.countDocuments({});
    checks.push({
      check:  'uber_reconciliation_ledger',
      ok:     true,
      detail: `${count} ledger row(s) (POST /admin/populate-ledger to refresh)`,
    });
  } catch (err: any) {
    checks.push({ check: 'uber_reconciliation_ledger', ok: false, detail: `mongo error: ${err?.message ?? err}` });
  }

  // 6. Cron token (only relevant if cron is provisioned).
  checks.push({
    check:  'UBER_RECON_CRON_TOKEN',
    ok:     !!process.env.UBER_RECON_CRON_TOKEN,
    detail: process.env.UBER_RECON_CRON_TOKEN
      ? 'present (Cloud Scheduler can call /cron)'
      : 'unset — /cron will refuse all requests until set',
  });

  const allOk        = checks.every(c => c.ok);
  const livePathOk   = checks.slice(0, 4).every(c => c.ok);   // env + creds + UEM state + mapping
  const advisory =
    !checks[0].ok || !checks[1].ok
      ? 'Drivers are not in live mode. Set UBER_RECON_R365_DRIVER=live and UBER_RECON_UEM_DRIVER=live.'
      : !checks[2].ok
        ? 'R365 credentials missing — graph will fail at the first navigation.'
        : !checks[3].ok
          ? 'UEM storage state missing — run scripts/login-uem.ts to generate it, then set UBER_UEM_STORAGE_STATE_PATH.'
          : !checks[4].ok
            ? 'Store mapping is empty — no locations to reconcile until seeded.'
            : livePathOk
              ? 'Live path is wired. The graph will attempt real reconciliations when Run All Ready is clicked.'
              : 'Some non-critical checks failed; see details.';

  res.json({
    ok:       allOk,
    livePath: livePathOk,
    checks,
    advisory,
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
  const sink     = makeScreenshotSink();
  const r365Mode = (process.env.UBER_RECON_R365_DRIVER || 'not-implemented').toLowerCase();
  const uemMode  = (process.env.UBER_RECON_UEM_DRIVER  || 'not-implemented').toLowerCase();
  const dryRun   = (process.env.UBER_RECON_DRY_RUN || '').toLowerCase() === 'true';
  const useLive  = r365Mode === 'live' || uemMode === 'live';

  await withR365Lock(`uber-recon sweep [${args.runs.length} runs]`, async () => {
    if (!useLive) {
      // Both drivers not-implemented — runs will refuse cleanly at first
      // driver call. No browser launched. This is the "fail-closed default"
      // — operator MUST set UBER_RECON_*_DRIVER=live to do anything real.
      for (const r of args.runs) {
        await runOne({
          ...args,
          run: r,
          uemDriver:  new NotImplementedUemDriver(),
          r365Driver: new NotImplementedR365BdDriver(),
          sink,
        });
      }
      return;
    }

    // Live mode — load UEM storage state if UEM driver is live. Failure
    // here surfaces as a structured error per-run so the dashboard reports
    // it cleanly rather than crashing the whole sweep.
    let uemStorageState: Awaited<ReturnType<typeof loadUemStorageState>> | null = null;
    if (uemMode === 'live') {
      try {
        uemStorageState = await loadUemStorageState();
        console.log(`[uber-routes] UEM storage-state loaded (${uemStorageState.cookies.length} cookies)`);
      } catch (err) {
        const reasonCode = err instanceof UemStorageStateError ? err.reasonCode : 'uem_storage_state_unreadable';
        const reason     = err instanceof Error ? err.message : String(err);
        console.error(`[uber-routes] UEM storage-state failed: ${reason}`);
        for (const r of args.runs) {
          pushResult(r.runId, {
            runId:      r.runId,
            outcome:    'refused',
            reasonCode: reasonCode as any,
            reason,
            bdNumber:   null,
            diffAmount: null,
            durationMs: 0,
          });
        }
        return;
      }
    }

    // R365: warm storage state is a fast-path optimisation but NOT required.
    // The canonical login is the same one the DSS pipeline uses — typing
    // R365_USERNAME / R365_PASSWORD into the form (see r365Login() in
    // dss-workflow.ts). Storage state being absent means "log in fresh on
    // this sweep"; that's the operator-friendly default — no JSON uploads,
    // no cookie ceremonies.
    let r365StorageState: Awaited<ReturnType<typeof loadR365StorageState>> | null = null;
    // R365 storage-state is INTENTIONALLY NOT loaded. Travis 2026-05-16:
    // stale R365 cookies caused page.goto(R365_URL) to hang in an OIDC
    // redirect chain — never fired DOMContentLoaded, timed out at 60s. The
    // bakery DSS pipeline launches a clean context and runs r365Login() fresh
    // each time; that's the deterministic path and Uber follows it now. The
    // r365Driver.login() node in the commit graph handles the credential
    // login idempotently (loggedIn flag short-circuits subsequent calls).
    r365StorageState = null;
    void r365Mode; // intentionally unused for storage-state purposes

    // ─── COPY OF BAKERY DSS APPROVE FLOW (server.ts:1294-1356) ─────────────
    // Travis directive 2026-05-17: "if you simply copy the flow and edit it,
    // then we can solve the login flow." Bakery DSS approve was proven again
    // 15:08-15:10Z today on cao-agent-platform/us-east4 — logged in, navigated
    // to DSS form, typed, attempted approve (rejected for missing GL accounts,
    // a data condition; the login + navigation + form load all worked).
    //
    // Copying that handler's exact shape:
    //   • chromium.launch direct (no retry wrapper)
    //   • ONE page for the whole sweep (not per-run)
    //   • r365Login PRE-graph, immediately after newPage (not buried inside
    //     a graph node 4+ levels deep behind 15s of Mongo gates)
    //   • Pass the logged-in page to each run; driver.login() short-circuits
    //     on the shared loggedIn page since the driver checks page.url()
    //     before re-running the OIDC handshake
    const browser = await chromium.launch({
      headless: true,
      args:     ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
    });
    const context = await browser.newContext({
      // 1456x816 viewport. Cycle 15 (2026-05-18 runId 20474cfb) confirmed
      // a vision-coordinate scaling bug: at 1920x1080 viewport, the PNG
      // screenshot is 2.07 MP which Anthropic auto-resizes to ~1.19 MP
      // (≈1456x816) before sending to the model. Claude returns click
      // coords in the resized 1456x816 space, but page.mouse.click()
      // dispatches them in the page's 1920x1080 coord space — every
      // click lands ~32% short of its visual target (Claude said
      // "image is 1456x816" in step 11 reasoning).
      // Fix: shrink viewport to 1456x816 so screenshot stays under the
      // Anthropic resize threshold (1456*816 = 1.19 MP). Now Claude sees
      // the image at native resolution and coords map 1:1 to page space.
      // Visual landmarks in the prompts (frame_005 of Carlos's walkthrough)
      // are described in PROPORTIONAL terms ("right-of-search left-of-help"),
      // not absolute pixels, so layout reflow at the smaller width is fine.
      viewport:  { width: 1456, height: 816 },
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    });
    const page = await context.newPage();

    // Track whether UEM cookies have been injected so we only do it once
    // across the sweep, even though we now have one shared page.
    let uemCookiesInjected = false;
    async function injectUemCookiesAfterR365Login(): Promise<void> {
      if (uemCookiesInjected || !uemStorageState) return;
      try {
        if (uemStorageState.cookies?.length) {
          await context.addCookies(uemStorageState.cookies as any);
        }
        uemCookiesInjected = true;
        console.log(`[uber-routes] UEM cookies injected (${uemStorageState.cookies?.length ?? 0}) after R365 login`);
      } catch (err: any) {
        console.warn(`[uber-routes] UEM cookie injection failed (non-fatal): ${err?.message ?? err}`);
      }
    }

    try {
      // PRE-GRAPH login: mirror server.ts:1306 exactly. After this returns,
      // `page` is sitting on /react/home and any subsequent driver.login()
      // call short-circuits via the loggedIn flag.
      console.log(`[uber-recon] pre-graph: calling r365Login() on shared page (mirroring server.ts:1306)`);
      const tLogin = Date.now();
      const { r365Login } = await import('./dss-workflow.js');
      await r365Login(page);
      console.log(`[uber-recon] pre-graph: r365Login OK in ${Date.now() - tLogin}ms; url=${page.url().slice(0, 100)}`);
      await injectUemCookiesAfterR365Login();

      for (const r of args.runs) {
        console.log(`[uber-recon] run ${r.runId} (${r.locationCode}): constructing drivers on already-logged-in page…`);
        const uemDriver: UemDriver = uemMode === 'live'
          ? new PlaywrightVisionUemDriver({ page })
          : new NotImplementedUemDriver();
        let r365Driver: R365BdDriver;
        if (r365Mode === 'live') {
          const live = new PlaywrightVisionR365BdDriver({
            page,
            onPostLogin: injectUemCookiesAfterR365Login,
          });
          // Mark the driver as already-logged-in since we did the login
          // above on the shared page. The driver's login() short-circuits
          // on this flag without re-attempting OIDC.
          (live as any).loggedIn = true;
          r365Driver = dryRun ? new DryRunR365BdDriver(live) : live;
        } else {
          r365Driver = new NotImplementedR365BdDriver();
        }
        console.log(`[uber-recon] run ${r.runId}: drivers constructed (uem=${uemMode}, r365=${r365Mode}, dryRun=${dryRun}); entering runUberCommitGraph…`);
        const tGraph = Date.now();
        await runOne({ ...args, run: r, uemDriver, r365Driver, sink });
        console.log(`[uber-recon] run ${r.runId}: runUberCommitGraph returned (${Date.now() - tGraph}ms)`);
      }
    } finally {
      await page.close().catch(() => {});
      await browser.close().catch(() => {});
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

// ─── Storage-state handlers ───────────────────────────────────────────────
//
// The "login" surface. UEM has no programmatic OAuth — the operator runs
// `npx tsx scripts/login-uem.ts` on their laptop (interactive Playwright,
// CAPTCHA + 2FA in a real browser window), gets a JSON file, and uploads
// it here. Upload validates shape, persists to Mongo, and kicks off a
// ledger populate so the table is useful immediately.

async function getStorageStateStatusHandler(_req: Request, res: Response): Promise<void> {
  try {
    const status = await getUemStorageStateStatus();
    res.json(status);
  } catch (err: any) {
    console.error('[uber-routes] storage-state/status failed:', err);
    res.status(500).json({ error: String(err?.message ?? err) });
  }
}

async function postStorageStateUploadHandler(req: Request, res: Response): Promise<void> {
  // Accept the storage state either as JSON body (preferred — the operator's
  // browser parses the file and POSTs the object) or wrapped under .json (in
  // case a future client sends multipart form metadata).
  const body = (req.body ?? {}) as { json?: unknown; cookies?: unknown };
  const candidate = body.json !== undefined ? body.json
                  : ('cookies' in body ? body : null);
  if (!candidate) {
    res.status(400).json({ error: 'Body must be the Playwright storage-state JSON (an object with a cookies array), or { json: <storage-state> }.' });
    return;
  }
  try {
    const saved = await saveUemStorageState(candidate);
    // Kick off a populate so the ledger has the latest periods × mapping rows.
    // Non-fatal — if populate fails the upload still succeeded and the
    // operator can click Run All Ready to retry.
    let populateError: string | null = null;
    let populateResult: { rowsEnsured: number; rowsPromoted: number } | null = null;
    try {
      const { populateUberLedger } = await import('./uber-ledger-seeder.js');
      const r = await populateUberLedger({});
      populateResult = { rowsEnsured: r.rowsEnsured, rowsPromoted: r.rowsPromoted };
    } catch (err) {
      populateError = String((err as any)?.message ?? err);
      console.warn('[uber-routes] post-upload populate failed (non-fatal):', err);
    }
    res.json({ ok: true, status: saved, populate: populateResult, populateError });
  } catch (err: any) {
    if (err instanceof UemStorageStateError) {
      res.status(400).json({ error: err.message, reasonCode: err.reasonCode });
      return;
    }
    console.error('[uber-routes] storage-state/upload failed:', err);
    res.status(500).json({ error: String(err?.message ?? err) });
  }
}

async function postStorageStateDisconnectHandler(_req: Request, res: Response): Promise<void> {
  try {
    await deleteUemStorageState();
    res.json({ ok: true });
  } catch (err: any) {
    console.error('[uber-routes] storage-state/disconnect failed:', err);
    res.status(500).json({ error: String(err?.message ?? err) });
  }
}

// ─── R365 storage-state handlers (parallel triple) ─────────────────────────

async function getR365StorageStateStatusHandler(_req: Request, res: Response): Promise<void> {
  try {
    const status = await getR365StorageStateStatus();
    res.json(status);
  } catch (err: any) {
    console.error('[uber-routes] r365-storage-state/status failed:', err);
    res.status(500).json({ error: String(err?.message ?? err) });
  }
}

async function postR365StorageStateUploadHandler(req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as { json?: unknown; cookies?: unknown };
  const candidate = body.json !== undefined ? body.json
                  : ('cookies' in body ? body : null);
  if (!candidate) {
    res.status(400).json({ error: 'Body must be the Playwright storage-state JSON (an object with a cookies array), or { json: <storage-state> }.' });
    return;
  }
  try {
    const saved = await saveR365StorageState(candidate);
    res.json({ ok: true, status: saved });
  } catch (err: any) {
    if (err instanceof R365StorageStateError) {
      res.status(400).json({ error: err.message, reasonCode: err.reasonCode });
      return;
    }
    console.error('[uber-routes] r365-storage-state/upload failed:', err);
    res.status(500).json({ error: String(err?.message ?? err) });
  }
}

async function postR365StorageStateDisconnectHandler(_req: Request, res: Response): Promise<void> {
  try {
    await deleteR365StorageState();
    res.json({ ok: true });
  } catch (err: any) {
    console.error('[uber-routes] r365-storage-state/disconnect failed:', err);
    res.status(500).json({ error: String(err?.message ?? err) });
  }
}

// ─── Interactive login (server-side Playwright) ───────────────────────────
//
// Replaces the operator-runs-CLI-and-uploads-JSON flow with a real login
// form. Server launches a headless Playwright session, types the operator's
// email + password, then returns whatever UEM requested next (2FA, CAPTCHA,
// success, or terminal failure). The UI polls via /login-peek between user
// inputs and submits each via /login-continue.

async function postLoginStartHandler(req: Request, res: Response): Promise<void> {
  const { email, password } = (req.body ?? {}) as { email?: string; password?: string };
  if (!email || !password) {
    res.status(400).json({ error: 'email and password are required' });
    return;
  }
  try {
    const snap = await startUemLogin({ email, password });
    res.json(snap);
  } catch (err: any) {
    console.error('[uber-routes] login-start failed:', err);
    res.status(500).json({ error: String(err?.message ?? err) });
  }
}

async function postLoginContinueHandler(req: Request, res: Response): Promise<void> {
  const { sessionId, code } = (req.body ?? {}) as { sessionId?: string; code?: string };
  if (!sessionId || code === undefined) {
    res.status(400).json({ error: 'sessionId and code are required' });
    return;
  }
  try {
    const snap = await continueUemLogin({ sessionId, code });
    res.json(snap);
  } catch (err: any) {
    console.error('[uber-routes] login-continue failed:', err);
    res.status(500).json({ error: String(err?.message ?? err) });
  }
}

async function postLoginCancelHandler(req: Request, res: Response): Promise<void> {
  const { sessionId } = (req.body ?? {}) as { sessionId?: string };
  if (!sessionId) {
    res.status(400).json({ error: 'sessionId required' });
    return;
  }
  await cancelUemLogin(sessionId);
  res.json({ ok: true });
}

function getLoginPeekHandler(req: Request, res: Response): void {
  const sessionId = String(req.query.sessionId || '');
  if (!sessionId) {
    res.status(400).json({ error: 'sessionId query param required' });
    return;
  }
  const snap = peekUemLogin(sessionId);
  if (!snap) {
    res.status(404).json({ error: 'session not found or expired' });
    return;
  }
  res.json(snap);
}

// ─── Operator reject ──────────────────────────────────────────────────────
//
// Travis 2026-05-15: each ledger row needs an explicit Approve OR Reject
// affordance (Winin-style). Approve = run the graph for this row (the
// existing /run path). Reject = mark this row as "do not auto-process" with
// an operator note. We model that by transitioning to `failed` with a
// reasonCode='operator_rejected' so the row still surfaces in the operator's
// review queue and can be re-queued later if the rejection was wrong.

async function postRejectHandler(req: Request, res: Response): Promise<void> {
  const { operatorReject } = await import('./uber-ledger.js');
  const { locationCode, payPeriodStart, operatorNote } = (req.body ?? {}) as {
    locationCode?: string; payPeriodStart?: string; operatorNote?: string;
  };
  if (!locationCode || !payPeriodStart || !operatorNote) {
    res.status(400).json({ error: 'locationCode + payPeriodStart + operatorNote required' });
    return;
  }
  const result = await operatorReject({ locationCode, payPeriodStart, operatorNote });
  if (!result.ok) {
    res.status(409).json({ error: result.reason, row: result.row });
    return;
  }
  res.json({ row: result.row });
}

// ─── Preview — run the read-only graph, persist plan to ledger ────────────
//
// Triggered by the dashboard when the operator wants to see the proposed
// Bank Deposit's line-items before approving. Runs the SAME nodes as the
// full graph (resolve_triple → fetch_uber_payout → open_bd_and_fetch_undeposited
// → compute_plan_estimate → gate_diff_sign_drift) but exits before any
// R365 mutation. The plan is persisted to the ledger row via
// saveLedgerPreview() so subsequent dashboard loads render instantly.

// ─── CSV ingest — the operator's upload path ──────────────────────────────
//
// Body shape: { csv: <string> } — the dashboard reads the file as text and
// posts the raw CSV contents. We use JSON (not multipart) so we don't have
// to add a new middleware; the existing express.json({ limit: '2mb' }) is
// bumped to 10mb on this route via a router-level override below.
//
// On each (Shop name, payPeriodStart) tuple parsed:
//   1. Map the Shop name → R365 locationCode via cao_store_mapping.
//      If unmapped, auto-upsert a placeholder row so the operator can
//      finish mapping it later via /admin/store-mapping. The row appears
//      in the ledger immediately with a "needs operator-mapped UEM
//      details" reasonCode so it's visible.
//   2. ensureLedgerRow for that (location, period). Promotes the row to
//      'ready' if the period's settlement date has passed.
//   3. saveLedgerPreview with the aggregated DepositPlanEstimate. Transaction
//      cards on the dashboard render the 5-line breakdown immediately.
//
// R365 side (Toast undeposited basis + R365 vision-driven approve) is
// unchanged — the CSV gives us the UEM half of every reconciliation.

async function postUploadCsvHandler(req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as { csv?: string };
  if (!body.csv || typeof body.csv !== 'string') {
    res.status(400).json({ error: 'Body must include { csv: "<file contents>" }' });
    return;
  }

  try {
    // Drive the ingest LangGraph. Each node emits a NodeEvent the UI can
    // surface via the existing SSE infrastructure if needed; for the
    // synchronous response we just await the final result.
    const { runUberCsvIngestGraph } = await import('./uber-csv-ingest-graph.js');
    const result = await runUberCsvIngestGraph({
      csv:                body.csv,
      fireReconciliation: true,
    });
    // 'duplicate' is a benign outcome — same file content already ingested.
    // Surface it as ok:true with the original metadata so the UI can show
    // "already ingested" without alarming the operator.
    if (result.outcome === 'duplicate') {
      res.json({
        ok:                        true,
        outcome:                   'duplicate',
        reasonCode:                result.reasonCode,
        message:                   result.reason,
        duplicateOf:               result.duplicateOf,
        ordersInFile:              0,
        previewsSaved:             0,
        previewsPreservedApproved: 0,
        ledgerRowsUpserted:        0,
        reconciliationFired:       false,
        durationMs:                result.durationMs,
      });
      return;
    }
    if (result.outcome !== 'ingested') {
      res.status(400).json({
        ok:           false,
        outcome:      result.outcome,
        reasonCode:   result.reasonCode,
        error:        result.reason || 'Ingest refused',
      });
      return;
    }
    res.json({
      ok:                        true,
      outcome:                   result.outcome,
      ordersInFile:              result.ordersInFile,
      shopNamesDiscovered:       result.shopNamesDiscovered,
      shopNamesNewlyMapped:      result.shopNamesAutoMapped,
      previewsSaved:             result.previewsSaved,
      previewsPreservedApproved: result.previewsPreservedApproved,
      ledgerRowsUpserted:        result.ledgerRowsUpserted,
      dateRange:                 result.dateRange,
      reconciliationFired:       result.reconciliationFired,
      durationMs:                result.durationMs,
    });
  } catch (err: any) {
    console.error('[uber-routes] CSV ingest failed:', err);
    res.status(500).json({ error: String(err?.message ?? err) });
  }
}

async function postPreviewHandler(req: Request, res: Response): Promise<void> {
  const { locationCode, payPeriodStart, payPeriodEnd: bodyEnd } = (req.body ?? {}) as {
    locationCode?:   string;
    payPeriodStart?: string;
    payPeriodEnd?:   string;
  };
  if (!locationCode || !payPeriodStart) {
    res.status(400).json({ error: 'locationCode + payPeriodStart required' });
    return;
  }

  const resolved = resolvePayPeriod({ payPeriodStart, payPeriodEnd: bodyEnd });
  if ('error' in resolved) {
    res.status(400).json({ error: resolved.error });
    return;
  }
  const pps = resolved.payPeriodStart;
  const ppe = resolved.payPeriodEnd;
  const user = (req as any).sessionUser ?? { userId: 'preview', userName: 'preview', userEmail: 'preview@cao.local' };

  try {
    await runPreviewOne({
      locationCode,
      payPeriodStart: pps,
      payPeriodEnd:   ppe,
      user,
      source:         'operator',
    });
  } catch (err) {
    console.error('[uber-routes] preview failed:', err);
    res.status(500).json({ error: String((err as any)?.message ?? err) });
    return;
  }

  // Return the freshly-saved ledger row so the UI can render immediately
  // without re-fetching the full ledger.
  const { getLedgerRow } = await import('./uber-ledger.js');
  const row = await getLedgerRow(locationCode, pps);
  res.json({ row });
}

async function runPreviewOne(args: {
  locationCode:   string;
  payPeriodStart: string;
  payPeriodEnd:   string;
  user:           { userId: string; userName: string; userEmail: string };
  source:         'cron' | 'operator' | 'replay';
}): Promise<void> {
  const { saveLedgerPreview } = await import('./uber-ledger.js');
  const sink     = makeScreenshotSink();
  const r365Mode = (process.env.UBER_RECON_R365_DRIVER || 'not-implemented').toLowerCase();
  const uemMode  = (process.env.UBER_RECON_UEM_DRIVER  || 'not-implemented').toLowerCase();
  const useLive  = r365Mode === 'live' || uemMode === 'live';

  await withR365Lock(`uber-preview ${args.locationCode}:${args.payPeriodStart}`, async () => {
    if (!useLive) {
      // Both drivers are not-implemented — preview will refuse cleanly at
      // the first driver call. Persist the refusal so the UI can surface
      // "driver not configured" without re-running.
      const preview = await runUberPlanPreview({
        ...args,
        runId:      randomUUID(),
        uemDriver:  new NotImplementedUemDriver(),
        r365Driver: new NotImplementedR365BdDriver(),
        sink,
      });
      await saveLedgerPreview({
        locationCode:       args.locationCode,
        payPeriodStart:     args.payPeriodStart,
        previewedAt:        new Date(preview.previewedAt),
        uberTotalPayout:    preview.uberPayout?.totalPayout ?? null,
        settlementDate:     preview.uberPayout?.settlementDate ?? null,
        toastInPeriodTotal: preview.toastInPeriodTotal,
        adjustments:        preview.planEstimate
          ? [
              ...preview.planEstimate.mappedAdjustments.map(a => ({ glAccount: a.glAccount, amount: a.amount, sourceLine: a.sourceLine })),
              { glAccount: '44500 - Ubereats /Diff', amount: preview.planEstimate.estimatedDiff, sourceLine: 'diff' },
            ]
          : null,
        depositTotal:       preview.planEstimate
          ? (preview.toastInPeriodTotal ?? 0) + preview.planEstimate.mappedAdjustments.reduce((s, a) => s + a.amount, 0) + preview.planEstimate.estimatedDiff
          : null,
        outcome:    preview.outcome,
        reasonCode: preview.reasonCode,
        reason:     preview.reason,
      });
      return;
    }

    // Live path: same driver-resolution as the run path, but DRY_RUN is
    // ignored — preview is intrinsically read-only on R365.
    let uemStorageState: Awaited<ReturnType<typeof loadUemStorageState>> | null = null;
    if (uemMode === 'live') {
      try {
        uemStorageState = await loadUemStorageState();
      } catch (err) {
        const reasonCode = err instanceof UemStorageStateError ? err.reasonCode : 'uem_storage_state_unreadable';
        const reason     = err instanceof Error ? err.message : String(err);
        await saveLedgerPreview({
          locationCode:       args.locationCode,
          payPeriodStart:     args.payPeriodStart,
          previewedAt:        new Date(),
          uberTotalPayout:    null,
          settlementDate:     null,
          toastInPeriodTotal: null,
          adjustments:        null,
          depositTotal:       null,
          outcome:            'refused',
          reasonCode,
          reason,
        });
        return;
      }
    }

    const browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
    });
    try {
      const context = await browser.newContext({
        viewport:     { width: 1440, height: 900 },
        userAgent:    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        storageState: uemStorageState ? (uemStorageState as any) : undefined,
      });
      const page = await context.newPage();
      try {
        const uemDriver: UemDriver = uemMode === 'live'
          ? new PlaywrightVisionUemDriver({ page })
          : new NotImplementedUemDriver();
        const r365Driver: R365BdDriver = r365Mode === 'live'
          ? new PlaywrightVisionR365BdDriver({ page })
          : new NotImplementedR365BdDriver();

        const preview = await runUberPlanPreview({
          ...args,
          runId:      randomUUID(),
          uemDriver,
          r365Driver,
          sink,
        });

        // Persist whatever we got — even a refusal carries reasonCode for
        // the UI to render an actionable error message.
        const totalAdjusted = preview.planEstimate
          ? preview.planEstimate.mappedAdjustments.reduce((s, a) => s + a.amount, 0) + preview.planEstimate.estimatedDiff
          : 0;
        const depositTotal = preview.planEstimate
          ? round2((preview.toastInPeriodTotal ?? 0) + totalAdjusted)
          : null;

        await saveLedgerPreview({
          locationCode:       args.locationCode,
          payPeriodStart:     args.payPeriodStart,
          previewedAt:        new Date(preview.previewedAt),
          uberTotalPayout:    preview.uberPayout?.totalPayout ?? null,
          settlementDate:     preview.uberPayout?.settlementDate ?? null,
          toastInPeriodTotal: preview.toastInPeriodTotal,
          adjustments:        preview.planEstimate
            ? [
                ...preview.planEstimate.mappedAdjustments.map(a => ({ glAccount: a.glAccount, amount: a.amount, sourceLine: a.sourceLine })),
                { glAccount: '44500 - Ubereats /Diff', amount: preview.planEstimate.estimatedDiff, sourceLine: 'diff' },
              ]
            : null,
          depositTotal,
          outcome:    preview.outcome,
          reasonCode: preview.reasonCode,
          reason:     preview.reason,
        });
      } finally {
        await page.close().catch(() => {});
        await context.close().catch(() => {});
      }
    } finally {
      await browser.close().catch(() => {});
    }
  });
}

function round2(n: number): number { return Math.round(n * 100) / 100; }

// ─── Auto-seed cao_store_mapping (post-login bootstrap) ───────────────────
//
// First-time CAO operators reach the dashboard without `cao_store_mapping`
// configured. The previous UX told them to ssh in and run a CLI script.
// This route is called automatically right after a successful login and
// seeds the canonical Quail Roost row (validated against Carlos's
// 2026-05-14 walkthrough) so the operator has at least one runnable
// location. Placeholders for the other 7 are seeded too IF the operator
// explicitly passes ?includePlaceholders=1.

async function postAutoSeedHandler(req: Request, res: Response): Promise<void> {
  try {
    const existingCount = await getStoreMappingCount();
    if (existingCount > 0) {
      res.json({ ok: true, action: 'noop', existing: existingCount });
      return;
    }
    const includePlaceholders = req.query.includePlaceholders === '1' || req.query.includePlaceholders === 'true';
    const result = await seedDefaultCaoMappings({ includePlaceholders });
    res.json({ ok: true, action: 'seeded', ...result });
  } catch (err: any) {
    console.error('[uber-routes] auto-seed failed:', err);
    res.status(500).json({ error: String(err?.message ?? err) });
  }
}

// ─── Preview all ready (post-login background fan-out) ────────────────────
//
// Operator just logged in — the ledger has rows but every card has
// previewedAt=null, so the cards show "Compute preview" CTAs instead of
// the actual transaction line-items. This route walks every `ready` row
// and runs the preview pipeline sequentially in the background, returning
// the job's progress via the in-memory PREVIEW_ALL_STATE.
//
// One concurrent job at a time per server (singleton). Subsequent calls
// while a job is in flight return the in-progress status without
// re-starting. The job releases its withR365Lock between rows so other
// flows (Approve & post) can interleave.

interface PreviewAllState {
  running:    boolean;
  startedAt:  number;
  totalRows:  number;
  completed:  number;
  failed:     number;
  /** Last error message; null on clean runs. */
  lastError:  string | null;
  /** Latest completed row's `(locationCode, payPeriodStart)` for UI ticker. */
  lastRow:    string | null;
}

let PREVIEW_ALL_STATE: PreviewAllState = {
  running: false, startedAt: 0, totalRows: 0, completed: 0, failed: 0, lastError: null, lastRow: null,
};

async function postPreviewAllReadyHandler(_req: Request, res: Response): Promise<void> {
  try {
    const result = await triggerPreviewAllReady();
    if (result.alreadyRunning) {
      res.json({ ok: true, alreadyRunning: true, state: PREVIEW_ALL_STATE });
      return;
    }
    if (result.totalRows === 0) {
      res.json({ ok: true, totalRows: 0, message: 'No ready rows to preview.' });
      return;
    }
    res.json({ ok: true, totalRows: result.totalRows, state: PREVIEW_ALL_STATE });
  } catch (err: any) {
    PREVIEW_ALL_STATE.running = false;
    console.error('[uber-routes] preview-all-ready dispatch failed:', err);
    res.status(500).json({ error: String(err?.message ?? err) });
  }
}

/** Trigger the existing preview-all-ready job from anywhere (including the
 *  CSV ingest graph). Idempotent against concurrent invocations — returns
 *  `alreadyRunning: true` if the previous job hasn't finished. */
export async function triggerPreviewAllReady(): Promise<{
  alreadyRunning: boolean;
  totalRows:      number;
}> {
  if (PREVIEW_ALL_STATE.running) {
    return { alreadyRunning: true, totalRows: PREVIEW_ALL_STATE.totalRows };
  }
  // Hard guard: if the UEM driver isn't configured, runUberPlanPreview will
  // unconditionally refuse with `driver_not_configured` and write that to
  // the preview fields — silently clobbering any 'planned' preview the
  // CSV ingest already wrote. Skip the whole sweep when the driver is
  // not-implemented; the CSV-derived previews stay intact and the Approve
  // button remains enabled.
  const uemMode = (process.env.UBER_RECON_UEM_DRIVER || 'not-implemented').toLowerCase();
  if (uemMode !== 'live' && uemMode !== 'simulated') {
    console.log(`[uber-routes] preview-all-ready skipped: UemDriver=${uemMode} (would clobber CSV-derived previews with driver_not_configured)`);
    return { alreadyRunning: false, totalRows: 0 };
  }
  const { listLedger } = await import('./uber-ledger.js');
  const readyRows = await listLedger({ state: 'ready' });
  if (readyRows.length === 0) {
    return { alreadyRunning: false, totalRows: 0 };
  }
  PREVIEW_ALL_STATE = {
    running: true, startedAt: Date.now(), totalRows: readyRows.length, completed: 0, failed: 0, lastError: null, lastRow: null,
  };
  // Drive in background — caller does not await.
  void (async () => {
    const user = { userId: 'preview-all', userName: 'preview-all', userEmail: 'preview-all@cao.local' };
    for (const row of readyRows) {
      try {
        await runPreviewOne({
          locationCode:   row.locationCode,
          payPeriodStart: row.payPeriodStart,
          payPeriodEnd:   row.payPeriodEnd,
          user,
          source:         'operator',
        });
        PREVIEW_ALL_STATE.completed += 1;
        PREVIEW_ALL_STATE.lastRow    = `${row.locationCode}:${row.payPeriodStart}`;
      } catch (err: any) {
        PREVIEW_ALL_STATE.failed += 1;
        PREVIEW_ALL_STATE.lastError = String(err?.message ?? err);
        console.warn(`[uber-routes] preview-all-ready row failed (${row.locationCode}:${row.payPeriodStart}):`, err);
      }
    }
    PREVIEW_ALL_STATE.running = false;
  })();
  return { alreadyRunning: false, totalRows: readyRows.length };
}

function getPreviewAllReadyStatusHandler(_req: Request, res: Response): void {
  res.json(PREVIEW_ALL_STATE);
}

// ─── Test hooks ───────────────────────────────────────────────────────────

export const __internal = {
  computeLastCompletedPayPeriod,
  resolvePayPeriod,
  getQueue,
};
