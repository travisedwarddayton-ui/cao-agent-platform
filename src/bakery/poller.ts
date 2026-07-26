// In-process ingest scheduler for the Bakery LOB.
//
// Three independent loops:
//   - Toast delta    → today only, every 3 min during business hours (7am–11pm ET)
//   - Toast backfill → last 7 days excluding today, every 60 min, all hours
//   - R365 sync      → daily R365 scrape, every 60 min
//
// Why split Toast into delta + backfill:
//   - The delta loop is the "real-time" surface — it keeps today's KPIs current
//     within ~3 min during open hours. Off-hours it sleeps (no orders happen
//     between 11pm–7am ET; calling Toast then just burns quota).
//   - The backfill loop refreshes embeddings + late-arriving order corrections
//     for the past week. It's idempotent (Toast ingest uses MERGE) so it
//     overlaps safely with the delta path; they touch different dates.
//
// Tiles read from Mongo + Neo4j and never trigger ingest from the click path.
// The poller is the only writer.

import { ingestAllLocations, backfillHistory, todayBusinessDate, dateToBusinessDate } from '../toast/ingest.js';
import { runScrapeAndStore } from '../r365/scraper.js';
import { ingestAllBakeriesLabor, ingestBakeriesLaborRange } from './labor_ingest.js';
import { ingestAllBakeriesCash,  ingestBakeriesCashRange  } from './cash_ingest.js';
import { ingestAllBakeriesEmployees }                       from './employees_ingest.js';
import { ingestAllBakeriesJobs }                            from './jobs_ingest.js';
import { ingestAllBakeriesInfo }                            from './info_ingest.js';
import { ingestAllBakeriesScheduledShifts, businessDateToIso } from './scheduled_shifts_ingest.js';

// ─── Cadence ──────────────────────────────────────────────────────────────────
const TOAST_DELTA_INTERVAL_MS    = 3  * 60 * 1000;
const TOAST_BACKFILL_INTERVAL_MS = 60 * 60 * 1000;
const R365_INTERVAL_MS           = 60 * 60 * 1000;

const STARTUP_DELAY_MS = 45 * 1000;   // settle Mongo + Neo4j on cold boot

// Business hours expressed in restaurant-local time (ET — Florida is the bulk
// of locations; PR is +1 from ET, both are awake during the same window).
const BUSINESS_HOUR_OPEN  = 7;   // inclusive
const BUSINESS_HOUR_CLOSE = 23;  // exclusive

function currentHourEt(): number {
  // Intl handles DST correctly — no manual offset math.
  return parseInt(
    new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: false, timeZone: 'America/New_York' }).format(new Date()),
    10,
  );
}

function isBusinessHours(): boolean {
  const h = currentHourEt();
  return h >= BUSINESS_HOUR_OPEN && h < BUSINESS_HOUR_CLOSE;
}

// ─── Per-source state ─────────────────────────────────────────────────────────
interface PollerState {
  running:    boolean;
  lastStart:  Date | null;
  lastEnd:    Date | null;
  lastOk:     boolean;
  lastError:  string | null;
  lastInfo:   string | null;
  skippedHours: number;   // count of off-hours skips for the delta loop
}

const _toastDelta:    PollerState = { running: false, lastStart: null, lastEnd: null, lastOk: false, lastError: null, lastInfo: null, skippedHours: 0 };
const _toastBackfill: PollerState = { running: false, lastStart: null, lastEnd: null, lastOk: false, lastError: null, lastInfo: null, skippedHours: 0 };
const _r365:          PollerState = { running: false, lastStart: null, lastEnd: null, lastOk: false, lastError: null, lastInfo: null, skippedHours: 0 };

let _toastDeltaTimer:    NodeJS.Timeout | null = null;
let _toastBackfillTimer: NodeJS.Timeout | null = null;
let _r365Timer:          NodeJS.Timeout | null = null;
let _previewSweepTimer:  NodeJS.Timeout | null = null;

// Reclaim expired DSS preview bundles. LanceDB has no server-side TTL index
// (Mongo did), so in Lance mode this loop is what enforces preview expiry;
// in Mongo mode sweepExpiredPreviews() is a no-op and this just ticks idle.
const PREVIEW_SWEEP_INTERVAL_MS = 10 * 60 * 1000;

export function getBakeryPollerStatus() {
  return {
    toastDelta:    { intervalMs: TOAST_DELTA_INTERVAL_MS,    businessHoursOnly: true,  ..._toastDelta },
    toastBackfill: { intervalMs: TOAST_BACKFILL_INTERVAL_MS, businessHoursOnly: false, ..._toastBackfill },
    r365:          { intervalMs: R365_INTERVAL_MS,           businessHoursOnly: false, ..._r365 },
    nowEt: { hour: currentHourEt(), inBusinessHours: isBusinessHours() },
  };
}

// ─── Toast delta (today only) ─────────────────────────────────────────────────
export async function runToastDeltaOnce(): Promise<void> {
  if (!isBusinessHours()) {
    _toastDelta.skippedHours++;
    return;   // silent — off-hours skips would spam the log
  }
  if (_toastDelta.running) {
    console.log('[bakery-poller] toast-delta tick skipped — previous still in flight');
    return;
  }
  _toastDelta.running = true;
  _toastDelta.lastStart = new Date();
  try {
    const businessDate = todayBusinessDate();
    const todayStartIso = businessDateToIso(businessDate, 'start');
    const todayEndIso   = businessDateToIso(businessDate, 'end');
    // Orders + labor + cash + scheduled shifts in parallel — different Toast
    // endpoints, shared token bucket. All idempotent on re-ingest.
    const [orderResult, laborResult, cashResult, schedResult] = await Promise.all([
      ingestAllLocations(businessDate, true),
      ingestAllBakeriesLabor(String(businessDate)),
      ingestAllBakeriesCash(String(businessDate)),
      ingestAllBakeriesScheduledShifts(todayStartIso, todayEndIso),
    ]);
    const orderTotals = Object.values(orderResult).reduce(
      (s: any, r: any) => ({ orders: s.orders + (r.orders || 0), embedded: s.embedded + (r.embedded || 0) }),
      { orders: 0, embedded: 0 },
    );
    const laborShifts  = laborResult.reduce((s, r) => s + r.fetched, 0);
    const liveOnClock  = laborResult.reduce((s, r) => s + r.liveOnClock, 0);
    const laborErrors  = laborResult.filter(r => r.error !== null).length;
    const cashEntries  = cashResult.reduce((s, r) => s + r.fetched, 0);
    const cashErrors   = cashResult.filter(r => r.error !== null).length;
    const schedShifts  = schedResult.reduce((s, r) => s + r.fetched, 0);
    const schedErrors  = schedResult.filter(r => r.error !== null).length;
    // Surface every per-store failure rather than burying as "X stores failed".
    // Silent failure on shifts (HTTP 400 from Toast date format) cost us a
    // full backfill cycle's worth of empty data — never let that happen quietly again.
    for (const r of laborResult) if (r.error) console.warn(`[bakery-poller] labor failed at ${r.location}: ${r.error}`);
    for (const r of cashResult)  if (r.error) console.warn(`[bakery-poller] cash failed at ${r.location}: ${r.error}`);
    for (const r of schedResult) if (r.error) console.warn(`[bakery-poller] scheduled-shifts failed at ${r.location}: ${r.error}`);
    _toastDelta.lastOk = true;
    _toastDelta.lastError = null;
    _toastDelta.lastInfo =
      `today=${businessDate} → ${orderTotals.orders} orders, ${orderTotals.embedded} embedded · ` +
      `${laborShifts} actual shifts (${liveOnClock} on the clock${laborErrors ? `, ${laborErrors} stores failed labor` : ''}) · ` +
      `${cashEntries} cash entries${cashErrors ? ` (${cashErrors} stores failed cash)` : ''} · ` +
      `${schedShifts} scheduled shifts${schedErrors ? ` (${schedErrors} stores failed sched)` : ''}`;
    console.log(`[bakery-poller] toast-delta ok — ${_toastDelta.lastInfo}`);
    // Drop cached Toast tool results so the next agent call recomputes against
    // the freshly-landed orders instead of waiting on TTL expiry.
    const dropped = (await import('../cache.js')).cacheInvalidate('tool:get_location_ranking:')
                  + (await import('../cache.js')).cacheInvalidate('tool:get_top_items:')
                  + (await import('../cache.js')).cacheInvalidate('tool:get_revenue_trend:');
    if (dropped > 0) console.log(`[bakery-poller] invalidated ${dropped} cached Toast tool entries`);
  } catch (err: any) {
    _toastDelta.lastOk = false;
    _toastDelta.lastError = err.message ?? String(err);
    console.error(`[bakery-poller] toast-delta failed: ${_toastDelta.lastError}`);
  } finally {
    _toastDelta.lastEnd = new Date();
    _toastDelta.running = false;
  }
}

// ─── Toast backfill (last 7 days excluding today) ─────────────────────────────
export async function runToastBackfillOnce(): Promise<void> {
  if (_toastBackfill.running) {
    console.log('[bakery-poller] toast-backfill tick skipped — previous still in flight');
    return;
  }
  _toastBackfill.running = true;
  _toastBackfill.lastStart = new Date();
  try {
    // backfillHistory(days, onProgress, skipDays) → ingests `skipDays+1` through `skipDays+days` days ago.
    // skipDays=0, days=7 → yesterday through 7 days ago. Today is owned by the delta loop.
    await backfillHistory(7, undefined, 0);

    // Labor + cash + scheduled-shifts backfill (last 7 days) plus directory
    // refreshes (employees, jobs, restaurant info). Idempotent upserts; safe
    // to overlap with the delta loop which writes today's data.
    const yesterday    = dateToBusinessDate(new Date(Date.now() - 1 * 86_400_000));
    const sevenDaysAgo = dateToBusinessDate(new Date(Date.now() - 7 * 86_400_000));
    // Schedules: pull a wider window — 7 days back (catch edits) AND 7 days
    // forward (catch newly-published schedules) — so the schedule view in the
    // dashboard always shows what's coming.
    const sevenDaysAhead = dateToBusinessDate(new Date(Date.now() + 7 * 86_400_000));
    const schedFromIso = businessDateToIso(sevenDaysAgo,  'start');
    const schedToIso   = businessDateToIso(sevenDaysAhead, 'end');

    const [laborSummary, cashSummary, schedResult, employeesResults, jobsResults, infoResults] = await Promise.all([
      ingestBakeriesLaborRange(sevenDaysAgo, yesterday),
      ingestBakeriesCashRange (sevenDaysAgo, yesterday),
      ingestAllBakeriesScheduledShifts(schedFromIso, schedToIso),
      ingestAllBakeriesEmployees(),
      ingestAllBakeriesJobs(),
      ingestAllBakeriesInfo(),
    ]);
    const employeesTotal  = employeesResults.reduce((s, r) => s + r.fetched, 0);
    const employeesErrors = employeesResults.filter(r => r.error !== null).length;
    const jobsTotal       = jobsResults.reduce((s, r) => s + r.fetched, 0);
    const jobsErrors      = jobsResults.filter(r => r.error !== null).length;
    const infoOk          = infoResults.filter(r => r.ok).length;
    const infoErrors      = infoResults.filter(r => !r.ok).length;
    const schedTotal      = schedResult.reduce((s, r) => s + r.fetched, 0);
    const schedErrors     = schedResult.filter(r => r.error !== null).length;
    // Loud per-store failures so silent regressions can't hide.
    for (const r of employeesResults) if (r.error) console.warn(`[bakery-poller] employees failed at ${r.location}: ${r.error}`);
    for (const r of jobsResults)      if (r.error) console.warn(`[bakery-poller] jobs failed at ${r.location}: ${r.error}`);
    for (const r of infoResults)      if (r.error) console.warn(`[bakery-poller] info failed at ${r.location}: ${r.error}`);
    for (const r of schedResult)      if (r.error) console.warn(`[bakery-poller] scheduled-shifts failed at ${r.location}: ${r.error}`);

    _toastBackfill.lastOk = true;
    _toastBackfill.lastError = null;
    _toastBackfill.lastInfo =
      `7d orders re-ingested · ${laborSummary.totalShifts} labor shifts (${laborSummary.totalErrors} day-errors) · ` +
      `${cashSummary.totalEntries} cash entries (${cashSummary.totalErrors} day-errors) · ` +
      `${schedTotal} scheduled shifts (-7d to +7d, ${schedErrors} store-errors) · ` +
      `${employeesTotal} employees (${employeesErrors} stores failed) · ` +
      `${jobsTotal} jobs (${jobsErrors} stores failed) · ` +
      `${infoOk}/${infoOk + infoErrors} restaurant info upserts`;
    console.log(`[bakery-poller] toast-backfill ok — ${_toastBackfill.lastInfo}`);
  } catch (err: any) {
    _toastBackfill.lastOk = false;
    _toastBackfill.lastError = err.message ?? String(err);
    console.error(`[bakery-poller] toast-backfill failed: ${_toastBackfill.lastError}`);
  } finally {
    _toastBackfill.lastEnd = new Date();
    _toastBackfill.running = false;
  }
}

// ─── R365 sync ────────────────────────────────────────────────────────────────
export async function runR365SyncOnce(): Promise<void> {
  if (_r365.running) {
    console.log('[bakery-poller] r365 tick skipped — previous still in flight');
    return;
  }
  _r365.running = true;
  _r365.lastStart = new Date();
  try {
    const result = await runScrapeAndStore();
    _r365.lastOk = true;
    _r365.lastError = null;
    _r365.lastInfo = `R365 sync ok — ${result?.rows?.length ?? '?'} rows`;
    console.log(`[bakery-poller] r365 ok — ${_r365.lastInfo}`);
    const dropped = (await import('../cache.js')).cacheInvalidate('tool:get_r365_window:')
                  + (await import('../cache.js')).cacheInvalidate('tool:get_reconciliation:');
    if (dropped > 0) console.log(`[bakery-poller] invalidated ${dropped} cached R365 tool entries`);
  } catch (err: any) {
    _r365.lastOk = false;
    _r365.lastError = err.message ?? String(err);
    console.error(`[bakery-poller] r365 failed: ${_r365.lastError}`);
  } finally {
    _r365.lastEnd = new Date();
    _r365.running = false;
  }
}

// ─── Lifecycle ────────────────────────────────────────────────────────────────
export function startBakeryPoller(): void {
  if (_toastDeltaTimer || _toastBackfillTimer || _r365Timer) return;
  console.log(
    `[bakery-poller] scheduled — toast-delta every ${TOAST_DELTA_INTERVAL_MS / 60000}m (business hours only, ${BUSINESS_HOUR_OPEN}am-${BUSINESS_HOUR_CLOSE - 12}pm ET), ` +
    `toast-backfill every ${TOAST_BACKFILL_INTERVAL_MS / 60000}m, ` +
    `r365 every ${R365_INTERVAL_MS / 60000}m, ` +
    `first runs in ${STARTUP_DELAY_MS / 1000}s`,
  );

  setTimeout(() => {
    runToastDeltaOnce().catch(err    => console.error(`[bakery-poller] toast-delta initial: ${err.message}`));
    runToastBackfillOnce().catch(err => console.error(`[bakery-poller] toast-backfill initial: ${err.message}`));
    runR365SyncOnce().catch(err      => console.error(`[bakery-poller] r365 initial: ${err.message}`));
  }, STARTUP_DELAY_MS);

  _toastDeltaTimer = setInterval(() => {
    runToastDeltaOnce().catch(err => console.error(`[bakery-poller] toast-delta tick: ${err.message}`));
  }, TOAST_DELTA_INTERVAL_MS);

  _toastBackfillTimer = setInterval(() => {
    runToastBackfillOnce().catch(err => console.error(`[bakery-poller] toast-backfill tick: ${err.message}`));
  }, TOAST_BACKFILL_INTERVAL_MS);

  _r365Timer = setInterval(() => {
    runR365SyncOnce().catch(err => console.error(`[bakery-poller] r365 tick: ${err.message}`));
  }, R365_INTERVAL_MS);

  _previewSweepTimer = setInterval(() => {
    void (async () => {
      try {
        const { sweepExpiredPreviews } = await import('../reconciliation/preview_store.js');
        const n = await sweepExpiredPreviews();
        if (n > 0) console.log(`[bakery-poller] swept ${n} expired preview bundle(s)`);
      } catch (err: any) {
        console.error(`[bakery-poller] preview-sweep tick: ${err?.message ?? err}`);
      }
    })();
  }, PREVIEW_SWEEP_INTERVAL_MS);
}

export function stopBakeryPoller(): void {
  if (_toastDeltaTimer)    { clearInterval(_toastDeltaTimer);    _toastDeltaTimer    = null; }
  if (_toastBackfillTimer) { clearInterval(_toastBackfillTimer); _toastBackfillTimer = null; }
  if (_r365Timer)          { clearInterval(_r365Timer);          _r365Timer          = null; }
  if (_previewSweepTimer)  { clearInterval(_previewSweepTimer);  _previewSweepTimer  = null; }
}
