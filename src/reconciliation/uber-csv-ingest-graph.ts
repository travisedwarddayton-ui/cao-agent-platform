// Uber CSV ingest LangGraph.
//
// Runs when the operator drops a UEM payout export onto the dashboard.
// Mirrors the topology of the existing commit + preview graphs (parse →
// validate → gate → write → audit) so the operator sees the same node-event
// stream + structured reasonCodes as for the rest of the platform.
//
// Topology:
//
//   START
//     │
//     ▼
//   dedupe_check         ─ SHA-256 of (BOM-stripped, LF, trimmed) body;
//     │                    short-circuit if already 'ingested'
//     ▼
//   validate_schema      ─ refuse early if the header isn't a UEM payout
//     │                    export (wrong report → no DB writes, no parse)
//     ▼
//   parse_csv            ─ csv-parse + aggregate per (shop, Mon-Sun period)
//     │
//     ▼
//   gate_no_data         ─ refuse if 0 order-summary rows
//     │
//     ▼
//   auto_seed_mappings   ─ upsert cao_store_mapping placeholders for new shops
//     │
//     ▼
//   upsert_ledger_rows   ─ ensureLedgerRow per (location, period)
//     │
//     ▼
//   save_previews        ─ saveLedgerPreview with UEM-side aggregate per row
//     │
//     ▼
//   fire_preview_all_ready  ─ kick off the existing background preview job
//     │                       (which hits R365 for the Toast basis)
//     ▼
//   complete_audit       ─ persist a CsvIngestEvent in Mongo for the audit log
//     │
//     ▼
//   END
//
// On any node failure, the graph short-circuits to complete_audit with a
// reasonCode so partial state is still recorded. The operator gets the same
// failure surface they get for the existing graphs.
//
// This graph does NOT touch UEM or R365 directly — the CSV already has all
// the UEM-side data, and the R365-side data is pulled by the downstream
// preview-all-ready job. So no Playwright, no vision API, no withR365Lock
// here; the whole graph runs in well under a second for typical inputs.

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { randomUUID } from 'crypto';

import type { NodeEvent } from './uber-commit-types.js';
import {
  parseUemPayoutCsv,
  validateUemPayoutCsvHeader,
  type ParseUemPayoutCsvResult,
  type ParsedUemPayoutCsv,
} from './uem-payout-csv.js';
import {
  lookupStoreTriple,
  upsertStoreTriple,
  lookupCanonicalCodeForShopName,
} from './uber-store-mapping.js';
import {
  ensureLedgerRow,
  saveLedgerPreview,
  promoteExpiredToReady,
  getLedgerRow,
} from './uber-ledger.js';
import { computeDepositPlanEstimate } from './uber-deposit-plan.js';
import {
  hashCsvContent,
  getPriorCsvIngest,
  recordCsvIngest,
  type PriorIngest,
} from './uber-csv-ingest-audit.js';

// ─── Public input/output ────────────────────────────────────────────────────

export interface UberCsvIngestInput {
  /** Raw CSV contents (operator's UEM export). */
  csv:          string;
  /** Auto-fire the existing preview-all-ready background job after the
   *  graph completes? Defaults to true (Travis 2026-05-15: "fires the
   *  reconciliation workflow after data is imported"). Set false in
   *  tests to keep the graph deterministic. */
  fireReconciliation?: boolean;
  /** Optional event sink — receives a NodeEvent per node transition for
   *  SSE streaming. */
  onNodeEvent?: (event: NodeEvent) => void;
  /** Optional runId; auto-allocated otherwise. */
  runId?:       string;
}

export interface UberCsvIngestResult {
  runId:                  string;
  outcome:                'ingested' | 'duplicate' | 'refused' | 'failed';
  reasonCode:             string | null;
  reason:                 string | null;
  /** Number of order-summary rows successfully parsed (one per UEM order). */
  ordersInFile:           number;
  /** Distinct shop names found in the file. */
  shopNamesDiscovered:    string[];
  /** Subset that did NOT have a cao_store_mapping row before this run. */
  shopNamesAutoMapped:    string[];
  /** (location × pay period) tuples written to the ledger. */
  ledgerRowsUpserted:     number;
  /** Subset that had saveLedgerPreview called against them this run. */
  previewsSaved:          number;
  /** Subset where the row was already 'approved' and the preview was
   *  left untouched to preserve historical accuracy. */
  previewsPreservedApproved: number;
  /** Earliest/latest Order date seen in the file. */
  dateRange:              { earliestISO: string | null; latestISO: string | null };
  /** Whether the post-ingest preview-all-ready job was kicked off. */
  reconciliationFired:    boolean;
  /** When outcome='duplicate' — the metadata of the original ingest. */
  duplicateOf?: {
    firstSeenAt:        string;
    attemptCount:       number;
    originalRunId:      string;
  };
  durationMs:             number;
}

// ─── State annotation ────────────────────────────────────────────────────────

const CsvIngestState = Annotation.Root({
  runId:               Annotation<string>(),
  csv:                 Annotation<string>(),
  csvHash:             Annotation<string>(),
  fireReconciliation:  Annotation<boolean>(),
  onNodeEvent:         Annotation<((e: NodeEvent) => void) | undefined>(),

  priorIngest:         Annotation<PriorIngest | null>(),
  parsed:              Annotation<ParseUemPayoutCsvResult | null>(),
  shopNamesAutoMapped: Annotation<string[]>(),
  ledgerRowsUpserted:  Annotation<number>(),
  previewsSaved:       Annotation<number>(),
  previewsPreservedApproved: Annotation<number>(),
  reconciliationFired: Annotation<boolean>(),

  outcome:             Annotation<'ingested' | 'duplicate' | 'refused' | 'failed' | null>(),
  reasonCode:          Annotation<string | null>(),
  reason:              Annotation<string | null>(),
});

type State = typeof CsvIngestState.State;

// ─── Helpers ────────────────────────────────────────────────────────────────

function emit(s: State, ev: Omit<NodeEvent, 'timestamp'>): void {
  const cb = s.onNodeEvent;
  if (!cb) return;
  try { cb({ ...ev, timestamp: new Date().toISOString() }); } catch { /* ignore */ }
}

function refuse(reasonCode: string, reason: string): Partial<State> {
  return { outcome: 'refused', reasonCode, reason };
}
function fail(reasonCode: string, reason: string): Partial<State> {
  return { outcome: 'failed', reasonCode, reason };
}

// ─── Nodes ──────────────────────────────────────────────────────────────────

async function dedupeCheck(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'dedupe_check', eventType: 'started' });
  if (!s.csv) return refuse('csv_missing', 'No CSV body supplied');
  if (s.csv.length > 15 * 1024 * 1024) {
    // Catch the size violation here too, BEFORE we hash 15+ MB of body
    // and BEFORE we feed an oversized first-line to csv-parse in
    // validate_schema. parse_csv still has the same check as belt-and-braces.
    return refuse('csv_too_large', `CSV is ${(s.csv.length / 1024 / 1024).toFixed(1)} MB; max is 15 MB`);
  }
  try {
    const hash  = hashCsvContent(s.csv);
    const prior = await getPriorCsvIngest(hash);
    if (prior && prior.firstOutcome === 'ingested') {
      // Short-circuit: same file content, already successfully ingested.
      emit(s, {
        nodeId: 'dedupe_check', eventType: 'completed',
        details: { hash: hash.slice(0, 12), action: 'duplicate', firstSeenAt: prior.firstSeenAt.toISOString(), attemptCount: prior.attemptCount },
      });
      return {
        csvHash:     hash,
        priorIngest: prior,
        outcome:     'duplicate',
        reasonCode:  'csv_already_ingested',
        reason:      `This CSV was already ingested at ${prior.firstSeenAt.toISOString()} (attempt #${prior.attemptCount}). No new records created.`,
      };
    }
    emit(s, {
      nodeId: 'dedupe_check', eventType: 'completed',
      details: { hash: hash.slice(0, 12), action: prior ? 'retry-prior-failure' : 'new' },
    });
    return { csvHash: hash, priorIngest: prior };
  } catch (err: any) {
    return fail('dedupe_check_failed', `dedupe_check: ${err?.message ?? err}`);
  }
}

async function validateSchema(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'validate_schema', eventType: 'started' });
  if (!s.csv || typeof s.csv !== 'string') {
    return refuse('csv_missing', 'No CSV body supplied');
  }
  const v = validateUemPayoutCsvHeader(s.csv);
  if (!v.ok) {
    // Distinguish "wrong UEM report" (e.g. inaccurate-orders) from
    // "totally unrelated file". Both refuse; the message differs so the
    // operator knows whether to switch reports or open a different file.
    const reason = v.appearsToBeUem
      ? `This looks like a UEM export but is missing required columns for the payout report: ${v.missingColumns.slice(0, 6).join(', ')}${v.missingColumns.length > 6 ? `, … (+${v.missingColumns.length - 6} more)` : ''}. Use Payments → Payouts → Statements → Download.`
      : `Not a UEM payout export. ${v.observedColumns.length === 0 ? 'No columns detected.' : `First columns seen: ${v.observedColumns.slice(0, 4).join(', ')}…`}. Expected the per-period payout CSV (Payments → Payouts → Statements → Download).`;
    emit(s, {
      nodeId: 'validate_schema', eventType: 'completed',
      details: { ok: false, missingColumnCount: v.missingColumns.length, appearsToBeUem: v.appearsToBeUem },
    });
    return refuse('csv_wrong_columns', reason);
  }
  emit(s, {
    nodeId: 'validate_schema', eventType: 'completed',
    details: { ok: true, columnCount: v.observedColumns.length },
  });
  return {};
}

async function parseCsv(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'parse_csv', eventType: 'started' });
  try {
    if (!s.csv || typeof s.csv !== 'string') {
      return refuse('csv_missing', 'No CSV body supplied');
    }
    if (s.csv.length > 15 * 1024 * 1024) {
      return refuse('csv_too_large', `CSV is ${(s.csv.length / 1024 / 1024).toFixed(1)} MB; max is 15 MB`);
    }
    const parsed = parseUemPayoutCsv(s.csv);
    emit(s, {
      nodeId: 'parse_csv', eventType: 'completed',
      details: {
        groups:        parsed.groups.length,
        shopNames:     parsed.shopNames.length,
        earliestISO:   parsed.dateRange.earliestISO,
        latestISO:     parsed.dateRange.latestISO,
        spannedWeeks:  parsed.spannedWeeks,
      },
    });
    return { parsed };
  } catch (err: any) {
    return fail('csv_parse_error', `parse_csv: ${err?.message ?? err}`);
  }
}

async function gateNoData(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'gate_no_data', eventType: 'started' });
  if (!s.parsed || s.parsed.groups.length === 0) {
    return refuse('csv_empty', 'The CSV had no order-summary rows. Make sure it\'s the per-period payout export, not the inaccurate-orders report.');
  }
  emit(s, { nodeId: 'gate_no_data', eventType: 'completed' });
  return {};
}

/** Look up the locationCode for a UEM shop name. Tries the canonical
 *  shop-name → R365-code table first (handles case + accent variation);
 *  falls back to a `?? - <suffix>` placeholder when the location is
 *  truly unknown. The placeholder branch lets the ingest still succeed
 *  for shops we haven't catalogued yet — the operator gets a hint via
 *  shopNamesAutoMapped in the ingest result. */
function shopNameToLocationCode(shopName: string): string {
  const canonical = lookupCanonicalCodeForShopName(shopName);
  if (canonical) return canonical;
  const m = /\(([^)]+)\)\s*$/.exec(shopName.trim());
  const suffix = (m ? m[1] : shopName).trim();
  return `?? - ${suffix}`;
}

async function autoSeedMappings(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'auto_seed_mappings', eventType: 'started' });
  const autoMapped: string[] = [];
  try {
    for (const group of s.parsed!.groups) {
      const locationCode = shopNameToLocationCode(group.shopName);
      const mapping = await lookupStoreTriple(locationCode);
      if (mapping.status === 'fresh') continue;
      // No mapping — drop a placeholder so the ledger row can land. The
      // operator updates UEM store UUID + R365 location code + checking
      // account via /admin/store-mapping later.
      await upsertStoreTriple({
        locationCode,
        uemStoreId:          `PLACEHOLDER-${(group.payout.transactionId || 'csv').slice(0, 8)}`,
        uemStoreName:        group.shopName,
        r365Location:        locationCode,
        r365CheckingAccount: `${locationCode} -PLACEHOLDER`,
        lastVerifiedAt:      new Date(),
      });
      autoMapped.push(group.shopName);
    }
    emit(s, { nodeId: 'auto_seed_mappings', eventType: 'completed', details: { autoMapped: autoMapped.length } });
    return { shopNamesAutoMapped: autoMapped };
  } catch (err: any) {
    return fail('auto_seed_failed', `auto_seed_mappings: ${err?.message ?? err}`);
  }
}

async function upsertLedgerRows(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'upsert_ledger_rows', eventType: 'started' });
  let upserted = 0;
  try {
    for (const group of s.parsed!.groups) {
      const locationCode = shopNameToLocationCode(group.shopName);
      await ensureLedgerRow({
        locationCode,
        payPeriodStart:         group.payPeriodStart,
        payPeriodEnd:           group.payPeriodEnd,
        expectedSettlementDate: group.payout.settlementDate,
      });
      upserted += 1;
    }
    // Move any rows whose settlement date has now passed to 'ready'.
    await promoteExpiredToReady(new Date()).catch(() => null);
    emit(s, { nodeId: 'upsert_ledger_rows', eventType: 'completed', details: { upserted } });
    return { ledgerRowsUpserted: upserted };
  } catch (err: any) {
    return fail('ledger_upsert_failed', `upsert_ledger_rows: ${err?.message ?? err}`);
  }
}

async function savePreviews(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'save_previews', eventType: 'started' });
  let saved = 0;
  let preservedApproved = 0;
  try {
    for (const group of s.parsed!.groups) {
      const locationCode = shopNameToLocationCode(group.shopName);

      // If the ledger row is already 'approved', the operator has already
      // committed a Bank Deposit in R365 against the historical preview
      // values. Overwriting the preview now would silently rewrite history
      // — the audit row would no longer match the BD that landed. Skip
      // and track the count for the result summary.
      const existing = await getLedgerRow(locationCode, group.payPeriodStart);
      if (existing && existing.state === 'approved') {
        preservedApproved += 1;
        continue;
      }

      const estimate = computeDepositPlanEstimate({
        uberPayout:         group.payout,
        toastInPeriodTotal: 0,       // ← R365 basis fills in during preview-all-ready
      });
      await saveLedgerPreview({
        locationCode,
        payPeriodStart:     group.payPeriodStart,
        previewedAt:        new Date(),
        uberTotalPayout:    group.payout.totalPayout,
        settlementDate:     group.payout.settlementDate,
        toastInPeriodTotal: null,
        adjustments: [
          ...estimate.mappedAdjustments.map(a => ({ glAccount: a.glAccount, amount: a.amount, sourceLine: a.sourceLine })),
          { glAccount: '44500 - Ubereats /Diff', amount: estimate.estimatedDiff, sourceLine: 'diff' },
        ],
        depositTotal:       null,
        outcome:            'planned',
        reasonCode:         null,
        reason:             null,
        // Capture the full UberPayout on the ledger row so the commit graph
        // can read CSV-derived data in fetch_uber_payout instead of calling
        // the UemDriver. This is what unblocks approval when the UEM live
        // driver isn't configured.
        uberPayoutRaw:      group.payout,
      });
      saved += 1;
    }
    emit(s, { nodeId: 'save_previews', eventType: 'completed', details: { saved, preservedApproved } });
    return { previewsSaved: saved, previewsPreservedApproved: preservedApproved };
  } catch (err: any) {
    return fail('save_previews_failed', `save_previews: ${err?.message ?? err}`);
  }
}

async function firePreviewAllReady(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'fire_preview_all_ready', eventType: 'started' });
  if (s.fireReconciliation === false) {
    emit(s, { nodeId: 'fire_preview_all_ready', eventType: 'skipped', details: { reason: 'disabled-by-caller' } });
    return { reconciliationFired: false };
  }
  try {
    // Late-import the routes module to keep this graph free of any
    // route-level dependencies for testing. The route's exported helper
    // is the canonical kick-off; we don't reach into its internal state.
    const { triggerPreviewAllReady } = await import('./uber-routes.js');
    await triggerPreviewAllReady();
    emit(s, { nodeId: 'fire_preview_all_ready', eventType: 'completed' });
    return { reconciliationFired: true };
  } catch (err: any) {
    // Non-fatal. The graph still completes 'ingested' — operator can
    // hit "Run reconciliation" manually from the dashboard.
    emit(s, {
      nodeId: 'fire_preview_all_ready', eventType: 'failed',
      details: { error: err?.message ?? String(err) },
    });
    return { reconciliationFired: false };
  }
}

async function completeAudit(s: State): Promise<Partial<State>> {
  emit(s, { nodeId: 'complete_audit', eventType: 'started' });
  const outcome = (s.outcome ?? 'ingested') as 'ingested' | 'duplicate' | 'refused' | 'failed';

  // Persist to the ingest-audit collection for future dedup + observability.
  // 'duplicate' outcomes bump attemptCount but don't overwrite firstResult
  // (recordCsvIngest uses $setOnInsert for that, so first-write semantics
  // are preserved by Mongo regardless of how we call it).
  if (s.csvHash) {
    try {
      // For audit purposes treat 'duplicate' as an attempt against the
      // already-ingested file — write the canonical 'ingested' outcome to
      // bump attemptCount cleanly.
      const auditOutcome = outcome === 'duplicate' ? 'ingested' : outcome;
      await recordCsvIngest({
        hash:    s.csvHash,
        outcome: auditOutcome,
        result: {
          runId:                s.runId,
          ordersInFile:         s.parsed?.groups.reduce((sum, g) => sum + g.orderCount, 0) ?? 0,
          shopNamesDiscovered:  s.parsed?.shopNames ?? [],
          shopNamesAutoMapped:  s.shopNamesAutoMapped ?? [],
          previewsSaved:        s.previewsSaved ?? 0,
          ledgerRowsUpserted:   s.ledgerRowsUpserted ?? 0,
          dateRange:            s.parsed?.dateRange ?? { earliestISO: null, latestISO: null },
        },
      });
    } catch (err: any) {
      // Audit write is best-effort. Don't fail the graph if Mongo blips.
      console.warn(`[csv-ingest-graph] audit write failed:`, err?.message ?? err);
    }
  }

  emit(s, {
    nodeId: 'complete_audit', eventType: 'completed',
    details: { outcome, reasonCode: s.reasonCode },
  });
  return { outcome };
}

// ─── Graph construction ────────────────────────────────────────────────────

function continueOrComplete(next: string) {
  // Treat any terminal outcome (refused / failed / duplicate) as "skip the
  // rest of the pipeline and go straight to audit". 'ingested' is the
  // happy-path provisional outcome that nodes propagate forward.
  return (s: State): string =>
    (s.outcome != null && s.outcome !== 'ingested')
      ? 'complete_audit'
      : next;
}

let _compiled: ReturnType<ReturnType<typeof build>['compile']> | null = null;

function build() {
  return new StateGraph(CsvIngestState)
    .addNode('dedupe_check',           dedupeCheck)
    .addNode('validate_schema',        validateSchema)
    .addNode('parse_csv',              parseCsv)
    .addNode('gate_no_data',           gateNoData)
    .addNode('auto_seed_mappings',     autoSeedMappings)
    .addNode('upsert_ledger_rows',     upsertLedgerRows)
    .addNode('save_previews',          savePreviews)
    .addNode('fire_preview_all_ready', firePreviewAllReady)
    .addNode('complete_audit',         completeAudit)

    .addEdge(START, 'dedupe_check')
    .addConditionalEdges('dedupe_check',           continueOrComplete('validate_schema'),         ['validate_schema', 'complete_audit'])
    .addConditionalEdges('validate_schema',        continueOrComplete('parse_csv'),               ['parse_csv', 'complete_audit'])
    .addConditionalEdges('parse_csv',              continueOrComplete('gate_no_data'),            ['gate_no_data', 'complete_audit'])
    .addConditionalEdges('gate_no_data',           continueOrComplete('auto_seed_mappings'),      ['auto_seed_mappings', 'complete_audit'])
    .addConditionalEdges('auto_seed_mappings',     continueOrComplete('upsert_ledger_rows'),      ['upsert_ledger_rows', 'complete_audit'])
    .addConditionalEdges('upsert_ledger_rows',     continueOrComplete('save_previews'),           ['save_previews', 'complete_audit'])
    .addConditionalEdges('save_previews',          continueOrComplete('fire_preview_all_ready'),  ['fire_preview_all_ready', 'complete_audit'])
    .addEdge('fire_preview_all_ready', 'complete_audit')
    .addEdge('complete_audit', END);
}

// ─── Public entry ──────────────────────────────────────────────────────────

export async function runUberCsvIngestGraph(input: UberCsvIngestInput): Promise<UberCsvIngestResult> {
  if (!_compiled) _compiled = build().compile();
  const startedAt = Date.now();
  const runId = input.runId || randomUUID();

  const final = await _compiled.invoke({
    runId,
    csv:                       input.csv,
    csvHash:                   '',
    fireReconciliation:        input.fireReconciliation ?? true,
    onNodeEvent:               input.onNodeEvent,
    priorIngest:               null,
    parsed:                    null,
    shopNamesAutoMapped:       [],
    ledgerRowsUpserted:        0,
    previewsSaved:             0,
    previewsPreservedApproved: 0,
    reconciliationFired:       false,
    outcome:                   null,
    reasonCode:                null,
    reason:                    null,
  } as State);

  const outcome = (final.outcome ?? 'ingested') as 'ingested' | 'duplicate' | 'refused' | 'failed';

  // When dedupe short-circuits, surface the original ingest's metadata so the
  // UI can render "already ingested at … (attempt #N)" instead of pretending
  // a no-op was a successful new ingest.
  const duplicateOf =
    outcome === 'duplicate' && final.priorIngest
      ? {
          firstSeenAt:   final.priorIngest.firstSeenAt.toISOString(),
          attemptCount:  final.priorIngest.attemptCount + 1, // +1 = this attempt
          originalRunId: final.priorIngest.firstResult?.runId ?? '',
        }
      : undefined;

  return {
    runId,
    outcome,
    reasonCode:                final.reasonCode,
    reason:                    final.reason,
    ordersInFile:              final.parsed?.groups.reduce((s, g) => s + g.orderCount, 0) ?? 0,
    shopNamesDiscovered:       final.parsed?.shopNames ?? [],
    shopNamesAutoMapped:       final.shopNamesAutoMapped,
    ledgerRowsUpserted:        final.ledgerRowsUpserted,
    previewsSaved:             final.previewsSaved,
    previewsPreservedApproved: final.previewsPreservedApproved ?? 0,
    dateRange:                 final.parsed?.dateRange ?? { earliestISO: null, latestISO: null },
    reconciliationFired:       final.reconciliationFired,
    duplicateOf,
    durationMs:                Date.now() - startedAt,
  };
}
