// Uber Eats → R365 Bank-Deposit reconciliation LangGraph (high-fidelity).
//
// Mirrors the dss-commit-graph.ts topology — gate → audit-pending → action
// layer → post-condition verify → audit-complete — refined to match the
// EMPIRICAL state-transitions observed in the 2026-05-14 walkthrough's 1fps
// frame index (LanceDB `frames` table) + Carlos's written SOP (`carlos-sop.docx`).
//
// Material changes from v1:
//
//   1. **/Diff is computed LIVE from R365's running Deposit Total** after
//      the four mapped rows land — not from abstract math. Carlos's SOP
//      phrasing: "any difference at that point". R365's display is the
//      authoritative source of the number that must be plugged; trusting
//      it eliminates a class of penny-rounding off-by-ones that would
//      otherwise sneak past the strict-zero gate.
//
//   2. **Date is set LAST, not first** (Carlos's SOP step 5: "Once the
//      number ties to the net amount, change the date"; frame 0195 confirms
//      the date field is mid-edit at the exact moment Approve dropdown
//      opens). Setting the date earlier risks R365 emitting validation
//      events on a partially-filled form.
//
//   3. **UEM daily-payout strip cross-check** — node 3 also reads the daily
//      breakdown; node 4 refuses if R365 is missing a day UEM showed
//      non-zero sales for (Toast import gap). A day UEM shows zero for is
//      legitimately absent from R365 and does NOT cause refusal.
//
//   4. **Finer-grained sub-nodes** — what was one mega-node `drive_r365_
//      fill_bd_form` is now five distinct steps (basics, mapped adjustments,
//      live /Diff, set date, plus the two verify gates). Each has its own
//      reasonCode, so a failed setLocation vs a failed addAdjustment yields
//      distinct telemetry.
//
//   5. **Approve dropdown semantics** — vision agent prompt encodes the
//      3-item dropdown (Approve / Approve and New / Approve and Close) and
//      directs the agent to pick plain "Approve" so verify_post_approve can
//      re-read Deposit Total before the form closes. Carlos selects
//      "Approve and Close" manually; the automation cannot.

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { randomUUID } from 'crypto';

import type {
  AdjustmentRow,
  DepositPlanActual,
  DepositPlanEstimate,
  NodeEvent,
  R365BankDepositRef,
  StoreTriple,
  UberPayout,
  UberReconInput,
  UberReconOutcome,
  UberReconReasonCode,
  UberReconResult,
  UndepositedRow,
} from './uber-commit-types.js';
import type { ScreenshotSink } from './vision-approve-agent.js';
import type { UemDriver }   from './uber-uem-driver.js';
import type { R365BdDriver } from './uber-r365-bd-driver.js';

import { lookupStoreTriple } from './uber-store-mapping.js';
import {
  computeDepositPlanEstimate,
  computeLiveDiff,
  UBER_GL_ACCOUNTS,
} from './uber-deposit-plan.js';
import { uberStrictZeroEpsilon } from './uber-soft-cap.js';
import {
  recordUberReconAttempt,
  completeUberReconAttempt,
  getRecentLocationResiduals,
  getUberReconHistory,
} from './uber-audit-store.js';
import {
  transitionLedger,
  ensureLedgerRow,
  getLedgerRow,
  type UberLedgerState,
} from './uber-ledger.js';

// ─── Public input/output ────────────────────────────────────────────────────

export interface UberCommitGraphInput extends UberReconInput {
  uemDriver:    UemDriver;
  r365Driver:   R365BdDriver;
  sink:         ScreenshotSink;
  onNodeEvent?: (event: NodeEvent) => void;
}

export type UberCommitGraphResult = UberReconResult;

// ─── State ─────────────────────────────────────────────────────────────────

const UberState = Annotation.Root({
  runId:           Annotation<string>(),
  locationCode:    Annotation<string>(),
  payPeriodStart:  Annotation<string>(),
  payPeriodEnd:    Annotation<string>(),
  user:            Annotation<UberReconInput['user']>(),
  source:          Annotation<UberReconInput['source']>(),

  uemDriver:       Annotation<UemDriver>(),
  r365Driver:      Annotation<R365BdDriver>(),
  sink:            Annotation<ScreenshotSink>(),
  onNodeEvent:     Annotation<((event: NodeEvent) => void) | undefined>(),

  triple:                  Annotation<StoreTriple | null>(),
  uberPayout:              Annotation<UberPayout | null>(),
  undepositedRows:         Annotation<UndepositedRow[] | null>(),
  toastInPeriodTotal:      Annotation<number | null>(),
  planEstimate:            Annotation<DepositPlanEstimate | null>(),
  planActual:              Annotation<DepositPlanActual | null>(),
  auditEventId:            Annotation<string | null>(),
  r365Bd:                  Annotation<R365BankDepositRef | null>(),
  liveTotalBeforeDiff:     Annotation<number | null>(),
  preApproveDepositTotal:  Annotation<number | null>(),
  postApproveDepositTotal: Annotation<number | null>(),

  outcome:    Annotation<UberReconOutcome | null>(),
  reasonCode: Annotation<UberReconReasonCode | null>(),
  reason:     Annotation<string | null>(),
});

type State = typeof UberState.State;

// ─── Helpers ───────────────────────────────────────────────────────────────

function emit(s: State, ev: Omit<NodeEvent, 'timestamp'>): void {
  const cb = s.onNodeEvent;
  if (!cb) return;
  try { cb({ ...ev, timestamp: new Date().toISOString() }); } catch { /* ignore */ }
}

function fail(reasonCode: UberReconReasonCode, reason: string): Partial<State> {
  return { outcome: 'refused', reasonCode, reason };
}

function escalate(reasonCode: UberReconReasonCode, reason: string): Partial<State> {
  return { outcome: 'escalated', reasonCode, reason };
}

function driverReasonCode(err: unknown): UberReconReasonCode {
  if (err && typeof err === 'object' && 'reasonCode' in err) {
    const c = (err as { reasonCode: unknown }).reasonCode;
    if (typeof c === 'string') return c as UberReconReasonCode;
  }
  return 'unexpected_error';
}

// ─── Node 1: resolve_triple ────────────────────────────────────────────────

async function resolveTriple(s: State): Promise<Partial<State>> {
  console.log(`[uber-graph] node 1/19 resolve_triple: start (location=${s.locationCode})`);
  emit(s, { nodeId: 'resolve_triple', eventType: 'started' });
  const t0 = Date.now();
  const result = await lookupStoreTriple(s.locationCode);
  console.log(`[uber-graph] node 1/19 resolve_triple: lookupStoreTriple returned in ${Date.now() - t0}ms (status=${result.status})`);
  if (result.status !== 'fresh' || !result.triple) {
    return fail('triple_missing',
      `Store-mapping lookup for "${s.locationCode}" returned status=${result.status}.`);
  }
  emit(s, { nodeId: 'resolve_triple', eventType: 'completed', details: { triple: result.triple } });
  return { triple: result.triple };
}

// ─── Node 1.5: gate_ledger_state ───────────────────────────────────────────
//
// Read the ledger row for (location, period) BEFORE any external system is
// touched. The job is to refuse anything that would create duplicate work
// in R365. Three independent checks — any one is a hard refusal:
//
//   1. row.state === 'approved'      → would create a duplicate R365 BD
//   2. row.state === 'running'       → another graph invocation is in flight
//   3. row.bdNumber !== null         → R365 BD already exists for this row,
//                                       even if the ledger state didn't
//                                       successfully write back (catches
//                                       partial-failure where approve
//                                       succeeded but the post-approve
//                                       ledger write crashed)
//   4. audit history has any         → defence-in-depth: the recon-audit
//      outcome='approved' attempt      collection is an independent record
//                                       of every prior successful approve.
//                                       If THAT says we've already synched
//                                       this (location, period), refuse —
//                                       even if the ledger row got reset.
//
// Pass through on states that are legitimately re-runnable:
//
//   (no row)         → ensure one (in `expected`); rely on downstream transition
//   expected         → proceed (operator's running it before settlement; logged)
//   ready            → proceed (normal case)
//   escalated/failed → proceed (auto-retry; operator may have re-queued explicitly,
//                      or operator may be invoking direct re-run)
//
// State-write happens in audit_pending (ready/expected → running). This node
// is read-only with respect to the ledger — it only gates entry. That keeps
// the state-machine progression atomic at audit_pending time and avoids a
// double-transition.

async function gateLedgerState(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'gate_ledger_state', eventType: 'started' });
  const row = await getLedgerRow(s.locationCode, s.payPeriodStart);

  // (4) Audit-collection check — independent of the ledger row. If the
  // recon-audit table has any prior approved attempt for this (location,
  // period), the transaction has already been synched to R365. Refuse.
  // Read FIRST so a corrupted/missing ledger row still hits this guard.
  const history = await getUberReconHistory(s.locationCode, s.payPeriodStart).catch(() => []);
  const priorApproved = history.find(h => h.outcome === 'approved');
  if (priorApproved) {
    return fail('already_synced_per_audit',
      `Ledger row ${s.locationCode}:${s.payPeriodStart} has a prior approved reconciliation in the audit log (eventId=${priorApproved._id}, BD=${priorApproved.r365Bd?.bdNumber ?? '?'}, approvedAt=${priorApproved.completedAt?.toISOString?.() ?? '?'}). Refusing to re-sync — would create a duplicate R365 BD. To force a re-run, operator must manually mark the audit entry void.`);
  }

  if (!row) {
    // No row yet — graph will create it in audit_pending. Proceed.
    emit(s, { nodeId: 'gate_ledger_state', eventType: 'completed', details: { ledgerState: '(none)', historyAttempts: history.length } });
    return {};
  }
  if (row.state === 'approved') {
    return fail('already_approved',
      `Ledger row ${s.locationCode}:${s.payPeriodStart} is already in 'approved' state (BD ${row.bdNumber ?? '?'}, /Diff $${row.diffAmount ?? '?'}). Refusing to re-run — would create duplicate R365 BD. To force a re-run, operator must manually re-queue the row from the dashboard first.`);
  }
  if (row.state === 'running') {
    return fail('concurrent_run',
      `Ledger row ${s.locationCode}:${s.payPeriodStart} is already in 'running' state (lastRunId=${row.lastRunId}, started ${row.lastRunStartedAt}). Another graph invocation is in flight — refusing to proceed to avoid duplicate work.`);
  }
  // (3) bdNumber set even though state isn't 'approved' — partial-failure
  // case where R365 saw an Approve but our post-approve ledger writeback
  // crashed. The BD exists in R365 regardless of what our ledger thinks.
  if (row.bdNumber) {
    return fail('bd_already_exists',
      `Ledger row ${s.locationCode}:${s.payPeriodStart} carries bdNumber=${row.bdNumber} but state=${row.state} (partial-failure indicator: previous approve reached R365 but our post-approve writeback crashed). Refusing to re-run — would create duplicate R365 BD. Operator must inspect R365 directly and either complete the writeback or unapprove the BD before retrying.`);
  }
  // expected | ready | escalated | failed — all legitimately re-runnable.
  emit(s, {
    nodeId: 'gate_ledger_state', eventType: 'completed',
    details: { ledgerState: row.state, attemptCount: row.attemptCount, historyAttempts: history.length },
  });
  return {};
}

// ─── Node 2: gate_period_boundary ──────────────────────────────────────────

async function gatePeriodBoundary(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'gate_period_boundary', eventType: 'started' });
  const start = parseISO(s.payPeriodStart);
  const end   = parseISO(s.payPeriodEnd);
  if (!start || !end) return fail('bad_pay_period', `Invalid ISO dates: start=${s.payPeriodStart}, end=${s.payPeriodEnd}`);
  if (start.getUTCDay() !== 1) return fail('bad_pay_period', `payPeriodStart ${s.payPeriodStart} is not a Monday`);
  if (end.getUTCDay() !== 0)   return fail('bad_pay_period', `payPeriodEnd ${s.payPeriodEnd} is not a Sunday`);
  const days = Math.round((end.getTime() - start.getTime()) / 86400000);
  if (days !== 6) return fail('bad_pay_period', `payPeriodStart..End span is ${days} days, expected 6`);
  emit(s, { nodeId: 'gate_period_boundary', eventType: 'completed' });
  return {};
}

// ─── Node 2.5: r365_login ───────────────────────────────────────────────────
//
// Drive R365 to a logged-in state before any node touches it. Same
// mechanism the DSS pipeline uses in production (r365Login in
// dss-workflow.ts): page.fill(email) → page.fill(password) → click submit →
// wait for /react/ redirect.
//
// The driver method is idempotent — repeated calls short-circuit once
// the page is authenticated. NotImplemented driver throws cleanly here,
// surfacing the missing config at the EARLIEST possible point in the
// graph rather than letting downstream R365 nodes fail with cryptic
// driver_not_configured surfacing as r365_form_load_failed.
//
// Travis 2026-05-15: the LangGraph is the right place for this. Cookies
// fall out as a side effect on the underlying browser context. The
// operator never uploads a JSON file.

async function r365Login(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'r365_login', eventType: 'started' });
  try {
    await s.r365Driver.login();
    emit(s, { nodeId: 'r365_login', eventType: 'completed' });
    return {};
  } catch (err: any) {
    return fail('r365_login_failed', `r365_login: ${err?.message ?? err}`);
  }
}

// ─── Node 2.6: gate_existing_bd_in_r365 ─────────────────────────────────────
//
// R-UBER-7 invariant: each (R365 Location, settlement-date) maps to at most
// ONE Bank Deposit in R365. Our Mongo-side dedupe (gate_ledger_state)
// covers BDs WE created. This node covers BDs Carlos may have created
// manually outside the automation.
//
// Reads from the uber_r365_external_bd_cache populated by the scan
// LangGraph. If the cache is stale (>10 min), triggers an inline scan
// before deciding — slow on the first stale check, fast on subsequent.
//
// Refusal policy (per plan decision #3):
//   - Approved BD found    → refuse with bd_already_posted_in_r365
//   - Unapproved BD found  → proceed but log a warning (draft BD; operator
//                             chose not to finalize it)
//   - No BD found          → proceed

async function gateExistingBdInR365(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'gate_existing_bd_in_r365', eventType: 'started' });
  try {
    const { getLedgerRow } = await import('./uber-ledger.js');
    const row = await getLedgerRow(s.locationCode, s.payPeriodStart);
    const settlementDate = row?.expectedSettlementDate ?? null;
    if (!settlementDate) {
      emit(s, { nodeId: 'gate_existing_bd_in_r365', eventType: 'skipped',
                details: { reason: 'no-settlement-date-on-ledger' } });
      return {};
    }

    // Cache-read only. The inline R365 scan (which used to fire here when the
    // cache was stale) is REMOVED — it was a 24-min vision-scrape that
    // dominated every reconciliation run. Per the original design comment in
    // uber-r365-bd-cache.ts: "the cache is one Mongo read; the scan graph
    // repopulates it on a 10-minute TTL or on an explicit operator click."
    // The scan is meant to run out-of-band, not inline. The Mongo
    // gate_ledger_state already prevents the automation from creating its
    // own duplicates; this cache only catches BDs Carlos creates manually
    // outside the automation — defense-in-depth, not critical path.
    const { findExistingBdForPeriod, readR365BdCache } = await import('./uber-r365-bd-cache.js');
    const cache = await readR365BdCache().catch(() => null);

    const existing = await findExistingBdForPeriod(s.locationCode, settlementDate).catch(() => null);
    if (existing && existing.status === 'Approved') {
      return fail('bd_already_posted_in_r365',
        `R365 already has an Approved Bank Deposit for ${s.locationCode} on ${settlementDate}: ${existing.bdNumber} (deposit total $${existing.depositTotal.toFixed(2)}, checking account ${existing.checkingAccount}). Refusing to re-run — would create a duplicate BD. R-UBER-7 invariant.`);
    }
    if (existing && existing.status === 'Unapproved') {
      emit(s, {
        nodeId: 'gate_existing_bd_in_r365', eventType: 'completed',
        details: { warn: 'unapproved-draft-exists', bdNumber: existing.bdNumber },
      });
      return {};
    }
    // No cache OR cache is stale OR no matching BD found. Proceed.
    // If `cache?.fresh === false` the operator should manually trigger
    // POST /api/uber-reconciliation/admin/scan-r365-bds to refresh — or
    // the future XHR-intercept reader will populate it on a schedule.
    if (!cache) {
      console.warn(`[uber-commit-graph] R365 BD cache is empty — proceeding on Mongo-ledger dedupe only. Trigger a manual scan to enable R365-side duplicate detection.`);
    } else if (!cache.fresh) {
      console.warn(`[uber-commit-graph] R365 BD cache is stale (age ${(cache.ageMs / 60_000).toFixed(1)}min) — proceeding on Mongo-ledger dedupe only.`);
    }
    emit(s, {
      nodeId: 'gate_existing_bd_in_r365', eventType: 'completed',
      details: { hasCache: !!cache, cacheFresh: cache?.fresh ?? false, existing: null },
    });
    return {};
  } catch (err: any) {
    // Defence-in-depth: if the cache machinery completely fails, don't
    // block the run — the Mongo-side dedupe layers still protect us.
    console.warn(`[uber-commit-graph] gate_existing_bd_in_r365 errored (non-fatal): ${err?.message ?? err}`);
    emit(s, { nodeId: 'gate_existing_bd_in_r365', eventType: 'failed',
              details: { error: err?.message ?? String(err) } });
    return {};
  }
}

// ─── Node 3: fetch_uber_payout (with daily breakdown) ──────────────────────

async function fetchUberPayout(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'fetch_uber_payout', eventType: 'started' });
  if (!s.triple) return fail('triple_missing', 'fetch_uber_payout: triple unresolved');

  // ─── CSV-derived path ─────────────────────────────────────────────
  // If the ledger row carries a CSV-derived UberPayout (saved by the CSV
  // ingest graph's save_previews node), use it directly. This bypasses
  // the UemDriver entirely — the data is already canonical, and the
  // CSV's per-order rows ARE the same payout statement UEM would surface
  // via the vision agent. Required for Travis's reconciliation workflow
  // where the operator drops the export and approves without a live UEM
  // browser session.
  //
  // Fall-back to UemDriver when no CSV payload is on the row (e.g. rows
  // pre-created by populateUberLedger before any CSV was ingested).
  try {
    const row = await getLedgerRow(s.locationCode, s.payPeriodStart);
    const csvPayout = (row as any)?.previewUberPayoutRaw as UberPayout | null | undefined;
    if (csvPayout && typeof csvPayout.totalPayout === 'number') {
      // Σ(parts) sanity check — CSV shape, NOT the UEM-vision-agent shape.
      // The UEM path uses `netTaxes` as a roll-up that sums to totalPayout
      // when added to (earnings, marketing, uberFees, NOE). The CSV parser
      // populates netTaxes per Carlos's identity (taxOnEarnings + taxOnNoe
      // + MFT ≈ 0), so that field can't be used for a sum-of-parts check
      // here.
      //
      // Correct CSV identity (per uem-payout-csv.ts header comment):
      //   totalPayout =
      //       (earnings + taxOnEarnings)              ← Sales (incl. tax)
      //     + netOrderErrorAdjustments                ← already incl. its tax
      //     + marketing
      //     + uberFees
      //     + marketplaceFacilitatorTax
      //     + (tips + capital + container + backupWithholding)  ← usually 0
      //
      // The first 5 terms are what we track; the last group is unaccounted
      // memo material (typically zero for bakery business but allowed to
      // drift up to a $0.50 epsilon).
      const sumOfParts =
          csvPayout.earnings
        + csvPayout.taxOnEarnings
        + csvPayout.netOrderErrorAdjustments
        + csvPayout.marketing
        + csvPayout.uberFees
        + csvPayout.marketplaceFacilitatorTax;
      if (Math.abs(sumOfParts - csvPayout.totalPayout) > 0.50) {
        return fail('uem_breakdown_inconsistent',
          `Σ(parts) = ${sumOfParts.toFixed(2)} ≠ totalPayout = ${csvPayout.totalPayout.toFixed(2)} (CSV source)`);
      }
      emit(s, {
        nodeId: 'fetch_uber_payout', eventType: 'completed',
        details: {
          source:       'csv-ledger',
          totalPayout:  csvPayout.totalPayout,
          dailyDays:    csvPayout.dailyBreakdown?.length ?? null,
        },
      });
      return { uberPayout: csvPayout };
    }
  } catch (err) {
    // Ledger lookup failed — log + fall through to UEM driver path.
    console.warn(`[uber-commit-graph] fetch_uber_payout: ledger lookup failed for ${s.locationCode}:${s.payPeriodStart}, falling back to UemDriver:`, err);
  }

  // ─── UEM-driver path (live or simulated) ──────────────────────────
  try {
    await s.uemDriver.selectStore({ storeId: s.triple.uemStoreId, storeName: s.triple.uemStoreName });
    await s.uemDriver.openPayoutsForPeriod({ startIso: s.payPeriodStart, endIso: s.payPeriodEnd });
    const payout = await s.uemDriver.readPayBreakdown({ sink: s.sink, runId: s.runId });

    // Sanity-check breakdown vs headline.
    const sumOfParts = payout.earnings + payout.marketing + payout.uberFees
                       + payout.netOrderErrorAdjustments + payout.netTaxes;
    if (Math.abs(sumOfParts - payout.totalPayout) > 0.50) {
      return fail('uem_breakdown_inconsistent',
        `Σ(parts) = ${sumOfParts.toFixed(2)} ≠ totalPayout = ${payout.totalPayout.toFixed(2)}`);
    }
    emit(s, {
      nodeId: 'fetch_uber_payout', eventType: 'completed',
      details: { source: 'uem-driver', totalPayout: payout.totalPayout, dailyDays: payout.dailyBreakdown?.length ?? null },
    });
    return { uberPayout: payout };
  } catch (err: any) {
    return fail(driverReasonCode(err), `fetch_uber_payout: ${err?.message ?? err}`);
  }
}

// ─── Node 4: open_bd_and_fetch_undeposited (with UEM cross-check) ──────────

async function openBdAndFetchUndeposited(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'open_bd_and_fetch_undeposited', eventType: 'started' });
  if (!s.triple) return fail('triple_missing', 'open_bd: triple unresolved');
  try {
    const bd = await s.r365Driver.openBankDepositForm({ locationCode: s.triple.r365Location });
    // 2026-05-18 cycle 16: the BD form opens with the LOGIN USER's default
    // location (Bird Road for the Travis user), NOT the locationCode passed.
    // R365's deep-link doesn't accept location in the URL — it must be set
    // via the form's Location dropdown after render. Inject setLocation
    // here BEFORE the undeposited-grid scrape because the grid is location-
    // scoped: scraping before the location is set returns rows for the
    // wrong location and the later strict-zero check fails. Carlos's SOP
    // ("Select the location and bank account" between Open Deposit and
    // Filter) confirms this is the correct order.
    await s.r365Driver.setLocation({ value: s.triple.r365Location });
    const rows = await s.r365Driver.listUndepositedUberEats();
    const annotated = rows.map((r): UndepositedRow => ({
      ...r,
      inPeriod: r.date >= s.payPeriodStart && r.date <= s.payPeriodEnd,
    }));
    const inPeriodRows = annotated.filter(r => r.inPeriod);
    if (inPeriodRows.length === 0) {
      return fail('r365_no_undeposited_rows',
        `No UberEats undeposited rows in period ${s.payPeriodStart}..${s.payPeriodEnd} for ${s.triple.r365Location}`);
    }

    // High-fidelity cross-check (Carlos's SOP: "Select the dates of the
    // daily payouts from the uber page"). UEM's daily strip is the
    // authority on which dates HAD orders. R365 must have a row for every
    // such date — a missing one is a Toast import gap and must refuse.
    // (Comparing AMOUNTS is intentionally NOT done — they differ by the
    // customer-collected tax which is on R365's side only.)
    const uemDays = s.uberPayout?.dailyBreakdown ?? null;
    if (uemDays) {
      const uemNonZeroDates = new Set(
        uemDays.filter(d => Math.abs(d.sales) > 0.005 || Math.abs(d.totalPayout) > 0.005)
               .map(d => d.date),
      );
      const r365Dates = new Set(inPeriodRows.map(r => r.date));
      const missing: string[] = [];
      for (const d of uemNonZeroDates) {
        if (!r365Dates.has(d)) missing.push(d);
      }
      if (missing.length > 0) {
        return fail('r365_missing_in_period_days',
          `UEM shows non-zero payouts on [${missing.join(', ')}] but R365 has no Toast-imported UberEats row for those dates. Toast import incomplete — refuse before any R365 mutation.`);
      }
    } else {
      // No UEM daily strip available — fall back to the env-tunable minimum.
      const minInPeriodDays = parseInt(process.env.UBER_RECON_MIN_IN_PERIOD_DAYS ?? '7', 10);
      if (Number.isFinite(minInPeriodDays) && inPeriodRows.length < minInPeriodDays) {
        return fail('r365_missing_in_period_days',
          `UEM daily strip unavailable for cross-check; falling back to min-days=${minInPeriodDays}; saw ${inPeriodRows.length}.`);
      }
    }

    const total = round2(inPeriodRows.reduce((sum, r) => sum + r.amount, 0));
    emit(s, { nodeId: 'open_bd_and_fetch_undeposited', eventType: 'completed',
              details: { bd, total, inPeriodCount: inPeriodRows.length, uemCrossChecked: !!uemDays } });
    return { r365Bd: bd, undepositedRows: annotated, toastInPeriodTotal: total };
  } catch (err: any) {
    return fail(driverReasonCode(err), `open_bd_and_fetch_undeposited: ${err?.message ?? err}`);
  }
}

// ─── Node 5: compute_plan_estimate ─────────────────────────────────────────

async function computePlanEstimate(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'compute_plan_estimate', eventType: 'started' });
  if (!s.uberPayout || s.toastInPeriodTotal == null) {
    return fail('unexpected_error', 'compute_plan_estimate: missing inputs');
  }
  try {
    const estimate = computeDepositPlanEstimate({
      uberPayout:         s.uberPayout,
      toastInPeriodTotal: s.toastInPeriodTotal,
    });
    emit(s, { nodeId: 'compute_plan_estimate', eventType: 'completed',
              details: { estimatedDiff: estimate.estimatedDiff } });
    return { planEstimate: estimate };
  } catch (err: any) {
    return fail('unexpected_error', `compute_plan_estimate: ${err?.message ?? err}`);
  }
}

// ─── Node 5.5: gate_diff_sign_drift ────────────────────────────────────────
//
// `pattern_strict_zero_with_diff_residual.md` gate #3: "The /Diff line sign
// should match the dominant direction of unmapped residual. A sign flip from
// prior runs is a signal something changed upstream."
//
// Implementation:
//   - Look up the last N completed-and-non-zero residuals for this location
//     (N defaults to 4, env-tunable via UBER_DIFF_SIGN_HISTORY_N).
//   - Require a minimum of 3 prior runs to have signal (insufficient_history
//     → skip silently; no escalation).
//   - Require a minimum estimate magnitude (default $0.10) — sub-cent flips
//     are arithmetic noise, not category drift.
//   - If ≥75% of prior runs had the OPPOSITE sign of the current estimate,
//     escalate with reasonCode='diff_sign_drift'.
//
// Fires BEFORE audit_pending so a flip leaves zero R365 mutation.

async function gateDiffSignDrift(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'gate_diff_sign_drift', eventType: 'started' });
  if (!s.planEstimate) return fail('unexpected_error', 'gate_diff_sign_drift: estimate missing');

  const minMagnitude = parseFloatEnv('UBER_DIFF_SIGN_MIN_MAGNITUDE', 0.10);
  if (Math.abs(s.planEstimate.estimatedDiff) < minMagnitude) {
    emit(s, { nodeId: 'gate_diff_sign_drift', eventType: 'skipped', details: { reason: 'sub-noise-magnitude' } });
    return {};
  }

  const historyN = parseIntEnv('UBER_DIFF_SIGN_HISTORY_N', 4);
  const recent   = await getRecentLocationResiduals(s.locationCode, historyN);
  const significantPrior = recent.filter(r => Math.abs(r) >= minMagnitude);
  if (significantPrior.length < 3) {
    emit(s, { nodeId: 'gate_diff_sign_drift', eventType: 'skipped',
              details: { reason: 'insufficient_history', priorCount: significantPrior.length } });
    return {};
  }

  const currentSign = Math.sign(s.planEstimate.estimatedDiff);
  const opposite    = significantPrior.filter(r => Math.sign(r) === -currentSign).length;
  const oppositeRatio = opposite / significantPrior.length;

  if (oppositeRatio >= 0.75) {
    return escalate('diff_sign_drift',
      `Estimated /Diff sign (${currentSign > 0 ? '+' : '-'}) flipped vs ${opposite}/${significantPrior.length} of last ${significantPrior.length} approved runs for ${s.locationCode}. Upstream category change suspected — operator review required before R365 mutation.`);
  }

  emit(s, { nodeId: 'gate_diff_sign_drift', eventType: 'completed',
            details: { currentSign, priorOpposite: opposite, priorTotal: significantPrior.length } });
  return {};
}

function parseFloatEnv(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}
function parseIntEnv(name: string, fallback: number): number {
  const v = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

// ─── Node 6: audit_pending ─────────────────────────────────────────────────
// (gate_diff_soft_cap was here in the v2 design — dropped 2026-05-15.
//  Strict-zero on the deposit total + gate_diff_sign_drift are the only
//  gates needed. The /Diff GL account 44500 is accounting completeness,
//  not a tolerance band; same philosophy as DSS overShort having no cap.)

async function auditPending(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'audit_pending', eventType: 'started' });
  try {
    const eventId = await recordUberReconAttempt({
      runId:              s.runId,
      locationCode:       s.locationCode,
      payPeriodStart:     s.payPeriodStart,
      payPeriodEnd:       s.payPeriodEnd,
      triple:             s.triple,
      uberPayout:         s.uberPayout,
      toastInPeriodTotal: s.toastInPeriodTotal,
      plan:               s.planEstimate,
      source:             s.source,
      user:               s.user,
    });

    // Ledger transition: ready → running. Best-effort to upsert the row
    // first (covers graph runs initiated outside the seeder, e.g. an
    // operator hitting the smoke route). The ledger is the work tracker;
    // the events row is the audit. Both must land before R365 mutation.
    // (Conceptually this is the same V2 fail-closed contract as the
    // events insert — the ledger transition can fail safely because the
    // events row already committed to "this attempt happened".)
    if (s.uberPayout?.settlementDate) {
      await ensureLedgerRow({
        locationCode:           s.locationCode,
        payPeriodStart:         s.payPeriodStart,
        payPeriodEnd:           s.payPeriodEnd,
        expectedSettlementDate: s.uberPayout.settlementDate,
      }).catch(() => { /* swallow — covered by retry below */ });
    }
    // Try ready → running first (the normal path: operator/cron flipped
    // expected→ready, then triggered the graph). If the row is in 'expected'
    // (operator clicked Approve before settlement-date auto-promotion ran),
    // promote it to 'ready' first so the ready → running transition lands.
    // This makes operator-driven early runs reflect in the ledger correctly
    // instead of silently leaving the row in 'expected' forever.
    const moveFields = { bumpAttempt: true, lastRunId: s.runId, lastRunStartedAt: new Date() };
    let ledgerMoved = await transitionLedger({
      locationCode:   s.locationCode,
      payPeriodStart: s.payPeriodStart,
      fromState:      'ready',
      toState:        'running',
      fields:         moveFields,
    }).catch(() => null);
    if (!ledgerMoved || !ledgerMoved.ok) {
      // Operator-override path: promote expected → ready, then ready → running.
      await transitionLedger({
        locationCode:   s.locationCode,
        payPeriodStart: s.payPeriodStart,
        fromState:      'expected',
        toState:        'ready',
        fields:         { operatorNote: 'auto-promoted by operator-triggered run' },
      }).catch(() => null);
      await transitionLedger({
        locationCode:   s.locationCode,
        payPeriodStart: s.payPeriodStart,
        fromState:      'ready',
        toState:        'running',
        fields:         moveFields,
      }).catch(() => null);
    }

    emit(s, { nodeId: 'audit_pending', eventType: 'completed', details: { eventId } });
    return { auditEventId: eventId };
  } catch (err: any) {
    return fail('audit_persist_failed_pending',
      `audit_pending: cannot persist — refusing before R365 mutation. ${err?.message ?? err}`);
  }
}

// ─── Node 8: bd_fill_basics — checking account, location, filter, tick ─────
//
// Carlos's SOP order: location/account FIRST, then filter, then tick rows.
// Date is intentionally NOT set here (deferred to node 11). The Adjustments
// tab is also NOT touched here.

async function bdFillBasics(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'bd_fill_basics', eventType: 'started' });
  if (!s.triple || !s.undepositedRows) return fail('unexpected_error', 'bd_fill_basics: missing inputs');
  const d = s.r365Driver;
  try {
    await d.setCheckingAccount({ value: s.triple.r365CheckingAccount });
    await d.setLocation({       value: s.triple.r365Location });

    const inPeriodIds = s.undepositedRows.filter(r => r.inPeriod).map(r => r.r365TxnId);
    const tickedBack  = await d.tickUndepositedRows({ r365TxnIds: inPeriodIds });
    if (tickedBack.length !== inPeriodIds.length) {
      return fail('r365_undeposited_tick_failed',
        `Requested ${inPeriodIds.length} rows but driver reports ${tickedBack.length} ticked`);
    }
    emit(s, { nodeId: 'bd_fill_basics', eventType: 'completed', details: { ticked: tickedBack.length } });
    return {};
  } catch (err: any) {
    return fail(driverReasonCode(err), `bd_fill_basics: ${err?.message ?? err}`);
  }
}

// ─── Node 9: bd_enter_mapped_adjustments — the four mapped rows ────────────

async function bdEnterMappedAdjustments(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'bd_enter_mapped_adjustments', eventType: 'started' });
  if (!s.triple || !s.planEstimate) return fail('unexpected_error', 'bd_enter_mapped_adjustments: missing inputs');
  try {
    for (const row of s.planEstimate.mappedAdjustments) {
      await s.r365Driver.addAdjustment({ row, locationCode: s.triple.r365Location });
    }
    emit(s, { nodeId: 'bd_enter_mapped_adjustments', eventType: 'completed' });
    return {};
  } catch (err: any) {
    return fail(driverReasonCode(err), `bd_enter_mapped_adjustments: ${err?.message ?? err}`);
  }
}

// ─── Node 10: bd_compute_and_enter_diff_live ────────────────────────────────
//
// Read R365's live Deposit Total (now reflecting the 4 mapped rows),
// compute /Diff = uber.totalPayout − liveTotal, type that as the 5th row.
// "any difference at that point" — Carlos's SOP step 6.

async function bdComputeAndEnterDiffLive(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'bd_compute_and_enter_diff_live', eventType: 'started' });
  if (!s.triple || !s.uberPayout || !s.planEstimate) {
    return fail('unexpected_error', 'bd_compute_and_enter_diff_live: missing inputs');
  }
  try {
    const liveTotal = await s.r365Driver.readDepositTotal();

    // No magnitude cap on /Diff. 44500 is a designated GL account for
    // irreducible residual (Tax-on-NOE-Adj has no chart mapping; daily
    // tax rounding is non-zero by construction). Strict-zero applies
    // downstream on the deposit total (verify_total_pre_approve), not
    // on the size of /Diff itself. gate_diff_sign_drift catches upstream
    // category changes more precisely than a magnitude cap would.

    const actual = computeLiveDiff({
      estimate:           s.planEstimate,
      liveTotalBeforeDiff: liveTotal,
      uberTotalPayout:    s.uberPayout.totalPayout,
    });

    // Type the 5th row (44500 - Ubereats /Diff).
    const diffRow: AdjustmentRow = actual.adjustments[actual.adjustments.length - 1];
    if (diffRow.glAccount !== UBER_GL_ACCOUNTS.diff) {
      return fail('unexpected_error', `internal: 5th row is "${diffRow.glAccount}", expected ${UBER_GL_ACCOUNTS.diff}`);
    }
    await s.r365Driver.addAdjustment({ row: diffRow, locationCode: s.triple.r365Location });

    emit(s, { nodeId: 'bd_compute_and_enter_diff_live', eventType: 'completed',
              details: { liveTotalBeforeDiff: liveTotal, diffAmount: actual.diffAmount } });
    return { planActual: actual, liveTotalBeforeDiff: liveTotal };
  } catch (err: any) {
    return fail(driverReasonCode(err), `bd_compute_and_enter_diff_live: ${err?.message ?? err}`);
  }
}

// ─── Node 11: bd_set_date_to_settlement — DONE LAST per Carlos's SOP ───────

async function bdSetDateToSettlement(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'bd_set_date_to_settlement', eventType: 'started' });
  if (!s.uberPayout) return fail('unexpected_error', 'bd_set_date_to_settlement: uberPayout missing');
  try {
    await s.r365Driver.setDate({ iso: s.uberPayout.settlementDate });
    emit(s, { nodeId: 'bd_set_date_to_settlement', eventType: 'completed',
              details: { date: s.uberPayout.settlementDate } });
    return {};
  } catch (err: any) {
    return fail(driverReasonCode(err), `bd_set_date_to_settlement: ${err?.message ?? err}`);
  }
}

// ─── Node 12: verify_total_pre_approve (strict-zero gate #1) ───────────────

async function verifyTotalPreApprove(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'verify_total_pre_approve', eventType: 'started' });
  if (!s.uberPayout) return fail('unexpected_error', 'verify_total_pre_approve: uberPayout missing');
  try {
    const actual = await s.r365Driver.readDepositTotal();
    const drift  = Math.abs(actual - s.uberPayout.totalPayout);
    const eps    = uberStrictZeroEpsilon();
    if (drift > eps) {
      return fail('deposit_total_mismatch_pre_approve',
        `R365 Deposit Total ${actual.toFixed(2)} vs Uber totalPayout ${s.uberPayout.totalPayout.toFixed(2)} drift ${drift.toFixed(4)} exceeds ε=${eps}`);
    }
    emit(s, { nodeId: 'verify_total_pre_approve', eventType: 'completed', details: { actual } });
    return { preApproveDepositTotal: actual };
  } catch (err: any) {
    return fail('unexpected_error', `verify_total_pre_approve: ${err?.message ?? err}`);
  }
}

// ─── Node 13: drive_r365_approve ───────────────────────────────────────────

async function driveR365Approve(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'drive_r365_approve', eventType: 'started' });
  try {
    await s.r365Driver.approve({ sink: s.sink, runId: s.runId });
    const bd: R365BankDepositRef = { ...(s.r365Bd!), status: 'Approved' };
    emit(s, { nodeId: 'drive_r365_approve', eventType: 'completed' });
    return { r365Bd: bd };
  } catch (err: any) {
    return fail('r365_approve_rejected', `drive_r365_approve: ${err?.message ?? err}`);
  }
}

// ─── Node 14: verify_post_approve (strict-zero gate #2) ────────────────────

async function verifyPostApprove(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'verify_post_approve', eventType: 'started' });
  if (!s.uberPayout) return fail('unexpected_error', 'verify_post_approve: uberPayout missing');
  try {
    const actual = await s.r365Driver.readDepositTotal();
    const drift  = Math.abs(actual - s.uberPayout.totalPayout);
    const eps    = uberStrictZeroEpsilon();
    if (drift > eps) {
      return fail('post_approve_drift',
        `Post-approve R365 Deposit Total ${actual.toFixed(2)} drifted ${drift.toFixed(4)} from Uber ${s.uberPayout.totalPayout.toFixed(2)} (ε=${eps})`);
    }
    emit(s, { nodeId: 'verify_post_approve', eventType: 'completed' });
    return { postApproveDepositTotal: actual, outcome: 'approved' };
  } catch (err: any) {
    return fail('unexpected_error', `verify_post_approve: ${err?.message ?? err}`);
  }
}

// ─── Recovery: auto_unapprove ──────────────────────────────────────────────

async function autoUnapprove(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'auto_unapprove', eventType: 'started' });
  if (s.r365Bd && s.r365Bd.status === 'Approved') {
    try {
      await s.r365Driver.unapprove({ bdNumber: s.r365Bd.bdNumber });
      const reverted: R365BankDepositRef = { ...s.r365Bd, status: 'Unapproved' };
      emit(s, { nodeId: 'auto_unapprove', eventType: 'completed' });
      return { r365Bd: reverted };
    } catch (err: any) {
      emit(s, { nodeId: 'auto_unapprove', eventType: 'failed', details: { error: err?.message ?? String(err) } });
      return { reason: `${s.reason ?? '(no reason)'} | auto_unapprove also failed: ${err?.message ?? err}` };
    }
  }
  emit(s, { nodeId: 'auto_unapprove', eventType: 'skipped' });
  return {};
}

// ─── Terminal: complete_audit ──────────────────────────────────────────────

// 2026-05-19: ledger transition lifted OUT of the auditEventId guard. The
// previous shape only transitioned the ledger when an audit event existed,
// but refusals at the FIRST nine gates (resolve_triple … gate_diff_sign_drift)
// happen BEFORE audit_pending mints the event. The ledger row therefore
// stayed in 'ready' indefinitely, looking like fresh work on every dashboard
// refresh (15 rows observed today: r365_undeposited_scrape_failed,
// uem_breakdown_inconsistent, r365_location_set_failed — none persisted to
// ledger). Now: audit-event persistence is best-effort and gated on
// auditEventId, but the ledger transition ALWAYS runs.
async function completeAudit(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'complete_audit', eventType: 'started' });

  const status = s.outcome === 'approved' ? 'approved'
              : s.outcome === 'escalated' ? 'escalated'
              : 'refused';
  // Use the actual plan if we got past node 10, else the estimate.
  const plan = s.planActual ?? s.planEstimate ?? null;
  const toState: UberLedgerState =
    s.outcome === 'approved'   ? 'approved'
    : s.outcome === 'escalated' ? 'escalated'
    : 'failed';
  const transitionFields = {
    lastRunCompletedAt: new Date(),
    lastReasonCode:     s.reasonCode,
    lastReason:         s.reason,
    bdNumber:           s.r365Bd?.bdNumber ?? null,
    diffAmount:         s.planActual?.diffAmount ?? null,
    residualAccountId:  s.planActual ? '44500 - Ubereats /Diff' : null,
  };

  // ─── 1. LEDGER TRANSITION (always runs) ───
  // Try the legal fromStates in the order they could legitimately be.
  // running: normal path (passed audit_pending).
  // ready: refused at a gate after gate_ledger_state but before audit_pending.
  // expected: operator clicked Approve on a future period — refused at
  //   gate_period_boundary or fetch_uber_payout before audit_pending's
  //   expected→ready promotion ran.
  // escalated/failed: re-run from a prior failed attempt that refused
  //   again at an early gate; we still want to overwrite lastReason*.
  const fromStateCandidates: UberLedgerState[] = ['running', 'ready', 'expected', 'escalated', 'failed'];
  let transitionLanded = false;
  for (const fromState of fromStateCandidates) {
    if (fromState === toState && toState === 'failed') continue;  // no-op self-transition
    const result = await transitionLedger({
      locationCode:   s.locationCode,
      payPeriodStart: s.payPeriodStart,
      fromState,
      toState,
      fields:         transitionFields,
    }).catch(() => null);
    if (result && result.ok) { transitionLanded = true; break; }
  }
  if (!transitionLanded) {
    console.warn(`[uber-graph] ledger transition to ${toState} failed for ${s.locationCode}:${s.payPeriodStart} (tried all fromStates).`);
  } else {
    console.log(`[uber-graph] ledger transition OK ${s.locationCode}:${s.payPeriodStart} → ${toState} (reason=${s.reasonCode ?? '-'})`);
  }

  // ─── 2. AUDIT-EVENT PERSISTENCE (only if audit_pending minted one) ───
  if (!s.auditEventId) {
    emit(s, { nodeId: 'complete_audit', eventType: 'completed', details: { status, auditPersisted: false, ledgerTransitioned: transitionLanded } });
    return {};
  }
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await completeUberReconAttempt(s.auditEventId, {
        status,
        outcome:    s.outcome ?? 'refused',
        reasonCode: s.reasonCode,
        reason:     s.reason,
        r365Bd:     s.r365Bd,
        plan,
      });
      emit(s, { nodeId: 'complete_audit', eventType: 'completed', details: { status, auditPersisted: true, ledgerTransitioned: transitionLanded, attempt } });
      return {};
    } catch (err) {
      lastErr = err;
      if (attempt < 3) await sleep(200 * Math.pow(3, attempt - 1));
    }
  }
  const wasApproved = s.outcome === 'approved';
  emit(s, { nodeId: 'complete_audit', eventType: 'failed', details: { error: String(lastErr) } });
  return {
    outcome:    'refused',
    reasonCode: 'audit_persist_failed_complete',
    reason: wasApproved
      ? `R365 may be Approved but audit ${s.auditEventId} could not be persisted: ${String(lastErr)}`
      : `Workflow failed (${s.reasonCode}) AND audit persist also failed: ${String(lastErr)}`,
  };
}

// ─── Routers ──────────────────────────────────────────────────────────────

function continueOrComplete(next: string) {
  return (s: State): string => (s.outcome != null ? 'complete_audit' : next);
}

const afterFillBasics             = (s: State): string => (s.outcome != null ? 'auto_unapprove' : 'bd_enter_mapped_adjustments');
const afterEnterMappedAdjustments = (s: State): string => (s.outcome != null ? 'auto_unapprove' : 'bd_compute_and_enter_diff_live');
const afterEnterDiffLive          = (s: State): string => (s.outcome != null ? 'auto_unapprove' : 'bd_set_date_to_settlement');
const afterSetDate                = (s: State): string => (s.outcome != null ? 'auto_unapprove' : 'verify_total_pre_approve');
const afterVerifyPre              = (s: State): string => (s.outcome != null ? 'auto_unapprove' : 'drive_r365_approve');
const afterApprove                = (s: State): string => (s.outcome != null ? 'auto_unapprove' : 'verify_post_approve');
const afterVerifyPost             = (s: State): string => (s.outcome === 'approved' ? 'complete_audit' : 'auto_unapprove');

// ─── Graph construction ────────────────────────────────────────────────────

let _compiled: ReturnType<ReturnType<typeof buildGraph>['compile']> | null = null;

// Exported so scripts/test-uber-flow.ts (and the quality-gate LangGraph) can
// introspect node count + edges without running the graph. Mirrors the bakery
// commit graph's `buildGraph()` export.
export function buildGraph() {
  return new StateGraph(UberState)
    .addNode('resolve_triple',                    resolveTriple)
    .addNode('gate_ledger_state',                 gateLedgerState)
    .addNode('gate_period_boundary',              gatePeriodBoundary)
    .addNode('r365_login',                        r365Login)
    .addNode('gate_existing_bd_in_r365',          gateExistingBdInR365)
    .addNode('fetch_uber_payout',                 fetchUberPayout)
    .addNode('open_bd_and_fetch_undeposited',     openBdAndFetchUndeposited)
    .addNode('compute_plan_estimate',             computePlanEstimate)
    .addNode('gate_diff_sign_drift',              gateDiffSignDrift)
    .addNode('audit_pending',                     auditPending)
    .addNode('bd_fill_basics',                    bdFillBasics)
    .addNode('bd_enter_mapped_adjustments',       bdEnterMappedAdjustments)
    .addNode('bd_compute_and_enter_diff_live',    bdComputeAndEnterDiffLive)
    .addNode('bd_set_date_to_settlement',         bdSetDateToSettlement)
    .addNode('verify_total_pre_approve',          verifyTotalPreApprove)
    .addNode('drive_r365_approve',                driveR365Approve)
    .addNode('verify_post_approve',               verifyPostApprove)
    .addNode('auto_unapprove',                    autoUnapprove)
    .addNode('complete_audit',                    completeAudit)

    .addEdge(START, 'resolve_triple')
    .addConditionalEdges('resolve_triple',                continueOrComplete('gate_ledger_state'),             ['gate_ledger_state', 'complete_audit'])
    .addConditionalEdges('gate_ledger_state',             continueOrComplete('gate_period_boundary'),          ['gate_period_boundary', 'complete_audit'])
    .addConditionalEdges('gate_period_boundary',          continueOrComplete('r365_login'),                    ['r365_login', 'complete_audit'])
    .addConditionalEdges('r365_login',                    continueOrComplete('gate_existing_bd_in_r365'),      ['gate_existing_bd_in_r365', 'complete_audit'])
    .addConditionalEdges('gate_existing_bd_in_r365',      continueOrComplete('fetch_uber_payout'),             ['fetch_uber_payout', 'complete_audit'])
    .addConditionalEdges('fetch_uber_payout',             continueOrComplete('open_bd_and_fetch_undeposited'), ['open_bd_and_fetch_undeposited', 'complete_audit'])
    .addConditionalEdges('open_bd_and_fetch_undeposited', continueOrComplete('compute_plan_estimate'),         ['compute_plan_estimate', 'complete_audit'])
    .addConditionalEdges('compute_plan_estimate',         continueOrComplete('gate_diff_sign_drift'),          ['gate_diff_sign_drift', 'complete_audit'])
    .addConditionalEdges('gate_diff_sign_drift',          continueOrComplete('audit_pending'),                 ['audit_pending', 'complete_audit'])
    .addConditionalEdges('audit_pending',                 continueOrComplete('bd_fill_basics'),                ['bd_fill_basics', 'complete_audit'])
    .addConditionalEdges('bd_fill_basics',                afterFillBasics,                                     ['bd_enter_mapped_adjustments', 'auto_unapprove'])
    .addConditionalEdges('bd_enter_mapped_adjustments',   afterEnterMappedAdjustments,                         ['bd_compute_and_enter_diff_live', 'auto_unapprove'])
    .addConditionalEdges('bd_compute_and_enter_diff_live',afterEnterDiffLive,                                  ['bd_set_date_to_settlement', 'auto_unapprove'])
    .addConditionalEdges('bd_set_date_to_settlement',     afterSetDate,                                        ['verify_total_pre_approve', 'auto_unapprove'])
    .addConditionalEdges('verify_total_pre_approve',      afterVerifyPre,                                      ['drive_r365_approve', 'auto_unapprove'])
    .addConditionalEdges('drive_r365_approve',            afterApprove,                                        ['verify_post_approve', 'auto_unapprove'])
    .addConditionalEdges('verify_post_approve',           afterVerifyPost,                                     ['complete_audit', 'auto_unapprove'])
    .addEdge('auto_unapprove', 'complete_audit')
    .addEdge('complete_audit', END);
}

// ─── Public entry ──────────────────────────────────────────────────────────

export async function runUberCommitGraph(input: UberCommitGraphInput): Promise<UberCommitGraphResult> {
  if (!_compiled) _compiled = buildGraph().compile();
  const startedAt = Date.now();
  const runId = input.runId || randomUUID();

  const final = await _compiled.invoke({
    runId,
    locationCode:    input.locationCode,
    payPeriodStart:  input.payPeriodStart,
    payPeriodEnd:    input.payPeriodEnd,
    user:            input.user,
    source:          input.source,
    uemDriver:       input.uemDriver,
    r365Driver:      input.r365Driver,
    sink:            input.sink,
    onNodeEvent:     input.onNodeEvent,
    triple:          null,
    uberPayout:      null,
    undepositedRows: null,
    toastInPeriodTotal: null,
    planEstimate:    null,
    planActual:      null,
    auditEventId:    null,
    r365Bd:          null,
    liveTotalBeforeDiff:     null,
    preApproveDepositTotal:  null,
    postApproveDepositTotal: null,
    outcome:         null,
    reasonCode:      null,
    reason:          null,
  } as State);

  const planFinal = final.planActual ?? final.planEstimate ?? null;
  const diffAmount = final.planActual?.diffAmount
                  ?? (final.planEstimate?.estimatedDiff ?? null);

  return {
    runId,
    outcome:    final.outcome ?? 'refused',
    reasonCode: final.reasonCode,
    reason:     final.reason,
    bdNumber:   final.r365Bd?.bdNumber ?? null,
    diffAmount,
    durationMs: Date.now() - startedAt,
  };

  // Note: planFinal is intentionally referenced for future telemetry use;
  // current return shape only surfaces diffAmount + bdNumber to callers.
  void planFinal;
}

// ─── Preview-only graph (no R365 mutation) ─────────────────────────────────
//
// Runs the read path: resolve_triple → gate_ledger_state → gate_period_boundary
// → fetch_uber_payout → open_bd_and_fetch_undeposited → compute_plan_estimate
// → gate_diff_sign_drift → END.
//
// The R365 BD form is OPENED (so the operator's actual checking account /
// undeposited grid drive the plan) but no field is typed, no row ticked, no
// adjustment added, no approve clicked. Safe to run on demand from the UI
// every time the operator wants a fresh preview.
//
// Used by the dashboard to render the proposed Bank Deposit's line-items
// (5 mapped adjustments + Toast subtotal + computed /Diff + Deposit Total)
// BEFORE the operator clicks Approve. Once they approve, the full graph
// runs (which re-fetches and re-validates — the preview is just for the
// human's eyes).

let _compiledPreview: ReturnType<ReturnType<typeof buildPreviewGraph>['compile']> | null = null;

function buildPreviewGraph() {
  // Same nodes as buildGraph(), but every edge that would lead to a write
  // (audit_pending / bd_*) goes to END instead. Two routing helpers below
  // jump to END on early failure or on completion of the last read node.
  const continueOrEnd = (next: string) =>
    (s: State): string => (s.outcome != null ? END : next);

  return new StateGraph(UberState)
    .addNode('resolve_triple',                resolveTriple)
    .addNode('gate_ledger_state',             gateLedgerState)
    .addNode('gate_period_boundary',          gatePeriodBoundary)
    .addNode('fetch_uber_payout',             fetchUberPayout)
    .addNode('open_bd_and_fetch_undeposited', openBdAndFetchUndeposited)
    .addNode('compute_plan_estimate',         computePlanEstimate)
    .addNode('gate_diff_sign_drift',          gateDiffSignDrift)

    .addEdge(START, 'resolve_triple')
    .addConditionalEdges('resolve_triple',                continueOrEnd('gate_ledger_state'),             ['gate_ledger_state', END])
    .addConditionalEdges('gate_ledger_state',             continueOrEnd('gate_period_boundary'),          ['gate_period_boundary', END])
    .addConditionalEdges('gate_period_boundary',          continueOrEnd('fetch_uber_payout'),             ['fetch_uber_payout', END])
    .addConditionalEdges('fetch_uber_payout',             continueOrEnd('open_bd_and_fetch_undeposited'), ['open_bd_and_fetch_undeposited', END])
    .addConditionalEdges('open_bd_and_fetch_undeposited', continueOrEnd('compute_plan_estimate'),         ['compute_plan_estimate', END])
    .addConditionalEdges('compute_plan_estimate',         continueOrEnd('gate_diff_sign_drift'),          ['gate_diff_sign_drift', END])
    .addEdge('gate_diff_sign_drift', END);
}

export interface UberPlanPreview {
  runId:               string;
  /** 'planned' on a clean read path; 'refused' or 'escalated' if any gate
   *  short-circuited. Mirrors UberReconOutcome semantics so the UI can use
   *  the same code paths. */
  outcome:             'planned' | 'refused' | 'escalated';
  reasonCode:          UberReconReasonCode | null;
  reason:              string | null;
  /** Captured at preview time. */
  uberPayout:          UberPayout | null;
  toastInPeriodTotal:  number | null;
  /** The 4 mapped adjustments + the ESTIMATED /Diff residual (computed
   *  arithmetically, before the live R365 mutation pass). Operator approves
   *  based on this; the executor re-derives /Diff from R365's running total. */
  planEstimate:        DepositPlanEstimate | null;
  /** R365 Bank Deposit ref captured when the form was opened — has bdNumber
   *  + location + status='Unapproved'. We DO NOT actually save the BD; this
   *  is just what the form showed during preview. */
  r365BdRef:           R365BankDepositRef | null;
  /** ISO timestamp of when this preview was captured. The ledger row uses
   *  this to decide "stale vs fresh". */
  previewedAt:         string;
  durationMs:          number;
}

export async function runUberPlanPreview(input: UberCommitGraphInput): Promise<UberPlanPreview> {
  if (!_compiledPreview) _compiledPreview = buildPreviewGraph().compile();
  const startedAt = Date.now();
  const runId = input.runId || randomUUID();

  const final = await _compiledPreview.invoke({
    runId,
    locationCode:    input.locationCode,
    payPeriodStart:  input.payPeriodStart,
    payPeriodEnd:    input.payPeriodEnd,
    user:            input.user,
    source:          input.source,
    uemDriver:       input.uemDriver,
    r365Driver:      input.r365Driver,
    sink:            input.sink,
    onNodeEvent:     input.onNodeEvent,
    triple:          null,
    uberPayout:      null,
    undepositedRows: null,
    toastInPeriodTotal: null,
    planEstimate:    null,
    planActual:      null,
    auditEventId:    null,
    r365Bd:          null,
    liveTotalBeforeDiff:     null,
    preApproveDepositTotal:  null,
    postApproveDepositTotal: null,
    outcome:         null,
    reasonCode:      null,
    reason:          null,
  } as State);

  // Map graph outcome → preview outcome.
  let outcome: 'planned' | 'refused' | 'escalated';
  if (final.outcome === 'escalated')      outcome = 'escalated';
  else if (final.reasonCode != null)      outcome = 'refused';
  else if (final.planEstimate != null)    outcome = 'planned';
  else                                    outcome = 'refused';

  return {
    runId,
    outcome,
    reasonCode:         final.reasonCode,
    reason:             final.reason,
    uberPayout:         final.uberPayout,
    toastInPeriodTotal: final.toastInPeriodTotal,
    planEstimate:       final.planEstimate,
    r365BdRef:          final.r365Bd,
    previewedAt:        new Date().toISOString(),
    durationMs:         Date.now() - startedAt,
  };
}

// ─── Utilities ────────────────────────────────────────────────────────────

function parseISO(iso: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isFinite(d.getTime()) ? d : null;
}
function round2(n: number): number { return Math.round(n * 100) / 100; }
function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }

export type { State as UberGraphState };
