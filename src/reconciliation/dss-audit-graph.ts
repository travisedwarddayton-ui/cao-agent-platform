// LangGraph audit for the DSS "no deposit recorded" symptom.
//
// Why this exists
// ───────────────
// Travis 2026-05-13: Carlos reported Islamorada 4/30, 5/2, 5/4 "still
// have the same issue. No deposit is being recorded." The audit JSON
// snapshot (gs://hivemind-travis-memory-eu/evidence/cao/audit/
// bakery_islamorada_r365.json) shows all three rows with the textbook
// phantom-shortage signature:
//
//     status=Approved, totalDeposit=0, overShort<0, approvedBy="Travis "
//     approvedOn=2026-05-07 (same day as the Bird Road regression that
//     triggered the 2026-05-09 commit-path refactor)
//
// These rows were approved via the OLD backend-PUT path that the 5/9
// refactor was designed to eliminate — but the fix doesn't retroact.
// They're frozen in R365 with $0 deposit and a non-zero overShort that
// matches what the Tills Overage/Shortage line absorbed in the journal
// (see Journal Entry screenshots: $484.00 on the 47000 line for 4/30).
//
// This module CLASSIFIES rows into outcome categories so the operator
// can hand the phantom-shortage subset to the existing unapprove +
// re-run-through-new-graph remediation. It does NOT modify R365 — it
// reads (from Mongo OR from a snapshot JSON) and emits a structured
// report.
//
// Topology
// ────────
//   START
//     → load_rows           (Mongo or snapshot — same shape)
//     → classify_each_row   (pure function over the row fields)
//     → group_by_outcome    (counts + arrays per category)
//     → derive_remediation  (which rows go to which remediation path)
//     → emit_report         (structured report; caller decides UX)
//   END
//
// Why a graph not a function: the classification has explicit
// preconditions (no totalDeposit field → unclassifiable, not just a
// silent zero). The remediation derivation depends on the
// classification. The report depends on the remediation. Each step
// can fail independently and the graph makes those failures named
// instead of swallowed.
//
// Outcome categories (the audit's typed taxonomy)
// ───────────────────────────────────────────────
//   phantom_shortage           — Approved + totalDeposit=0 + overShort<0.
//                                The 5/7 backend-PUT pattern. Books wrong;
//                                cash that came in is held in
//                                Tills Overage/Shortage instead of a
//                                Deposit 1 journal line. REMEDIABLE via
//                                unapprove + re-run-through-new-graph.
//
//   operational_variance       — Approved + totalDeposit>0 + overShort≠0.
//                                Deposit WAS typed but the store-level
//                                cash count didn't tie. Not a code bug —
//                                operational follow-up at the store.
//
//   clean                      — Approved + totalDeposit>0 + overShort=0.
//                                Healthy row, nothing to do.
//
//   approved_zero_no_cash      — Approved + totalDeposit=0 + overShort=0.
//                                No cash that day (all card / Uber). Healthy.
//
//   not_approved               — status ≠ Approved. Pipeline either refused
//                                or never ran. Falls into the chronic
//                                Islamorada backlog category — surface to
//                                the operator but no automated remediation.
//
//   unclassifiable             — Missing fields needed to classify. Indicates
//                                stale or corrupted audit row; never silently
//                                bucket as "clean".

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';

// ─── Public types ───────────────────────────────────────────────────────────

/** The fields the audit reads. Matches what's in the
 *  bakery_<location>_r365.json snapshot and what fetchDSSStatusMap
 *  returns from the live grid. */
export interface DSSRowForAudit {
  date:           string;                  // ISO 'YYYY-MM-DD'
  location:       string;
  status:         string;                  // 'Approved' | 'In Progress' | 'Saved' | ...
  totalDeposit:   number | null;
  overShort:      number | null;
  netSales:       number | null;
  approvedBy?:    string | null;
  approvedOn?:    string | null;
}

export type AuditOutcome =
  | 'phantom_shortage'
  | 'operational_variance'
  | 'clean'
  | 'approved_zero_no_cash'
  | 'not_approved'
  | 'unclassifiable';

export interface ClassifiedRow {
  date:        string;
  location:    string;
  outcome:     AuditOutcome;
  /** Two-sentence explanation of why this row got this outcome. The
   *  customer-facing diagnosis; do not strip on display. */
  diagnosis:   string;
  /** Inputs to the classifier, echoed back for the report. */
  status:        string;
  totalDeposit:  number | null;
  overShort:     number | null;
  netSales:      number | null;
  approvedBy:    string | null;
  approvedOn:    string | null;
}

export type RemediationKind =
  | 'unapprove_and_rerun'   // safe: hand to runDSSCommitGraph
  | 'store_followup'         // operational, not code
  | 'operator_review'        // unknown / unclassifiable / not_approved
  | 'none';                  // clean rows

export interface RemediationItem {
  date:           string;
  location:       string;
  outcome:        AuditOutcome;
  kind:           RemediationKind;
  expectedDepositHint: number | null;   // best guess from |overShort| when phantom_shortage
  note:           string;
}

export interface AuditReport {
  ranAt:          Date;
  rowCount:       number;
  counts:         Record<AuditOutcome, number>;
  rows:           ClassifiedRow[];
  remediation:    RemediationItem[];
  /** Plain-English summary intended for forwarding to a reporter
   *  (Carlos, store manager) without further editing. */
  summary:        string;
}

// ─── State ──────────────────────────────────────────────────────────────────

const State = Annotation.Root({
  rawRows:     Annotation<DSSRowForAudit[]>({ default: () => [],   reducer: (_, v) => v }),
  classified:  Annotation<ClassifiedRow[]>({  default: () => [],   reducer: (_, v) => v }),
  counts:      Annotation<Record<AuditOutcome, number>>({
                  default: () => emptyCounts(), reducer: (_, v) => v }),
  remediation: Annotation<RemediationItem[]>({ default: () => [],  reducer: (_, v) => v }),
  summary:     Annotation<string>({ default: () => '', reducer: (_, v) => v }),
});

type S = typeof State.State;

function emptyCounts(): Record<AuditOutcome, number> {
  return {
    phantom_shortage:       0,
    operational_variance:   0,
    clean:                  0,
    approved_zero_no_cash:  0,
    not_approved:           0,
    unclassifiable:         0,
  };
}

// ─── Pure classifier (exported for unit tests) ──────────────────────────────

/**
 * The classifier. Pure function — given a row, returns the outcome
 * category + a one-paragraph diagnosis. The audit graph wraps this;
 * tests hit it directly.
 *
 * Half-cent epsilon throughout (matches the existing strict-zero gate
 * in approval-gates.ts — books either close or refuse).
 */
export function classifyDSSRow(row: DSSRowForAudit): ClassifiedRow {
  const eps = 0.005;
  const status     = row.status ?? '';
  const dep        = row.totalDeposit;
  const ovs        = row.overShort;
  const netSales   = row.netSales;
  const approved   = status.toLowerCase() === 'approved';

  const base = {
    date:         row.date,
    location:     row.location,
    status,
    totalDeposit: dep,
    overShort:    ovs,
    netSales,
    approvedBy:   row.approvedBy ?? null,
    approvedOn:   row.approvedOn ?? null,
  };

  // Missing required fields → unclassifiable. Do NOT default-bucket.
  if (dep === null || dep === undefined || ovs === null || ovs === undefined) {
    return {
      ...base,
      outcome:   'unclassifiable',
      diagnosis: `Row is missing totalDeposit and/or overShort. Cannot classify deposit state without both fields. Re-run the R365 grid scrape for this date to capture them.`,
    };
  }

  // Not Approved → pipeline didn't (or wouldn't) commit. Don't try to
  // remediate; surface to operator with the chronic-backlog framing.
  if (!approved) {
    return {
      ...base,
      outcome:   'not_approved',
      diagnosis: `Row stays in status "${status}" — pipeline either refused at the gate or never ran. Per Islamorada's documented chronic-backlog profile, this is usually a data-entry / cash-handling issue at the store, not a code bug. Investigate before retrying.`,
    };
  }

  // Approved branch. Three sub-cases keyed off (totalDeposit, overShort).
  const depZero  = Math.abs(dep) <= eps;
  const ovsZero  = Math.abs(ovs) <= eps;

  if (depZero && !ovsZero) {
    // The phantom-shortage signature. The 5/7 backend-PUT pattern.
    return {
      ...base,
      outcome:   'phantom_shortage',
      diagnosis: `PHANTOM SHORTAGE: row is Approved but totalDeposit=$0 and overShort=$${ovs.toFixed(2)}. ` +
                 `In the journal, the cash that came in went into Tills Overage/Shortage instead of a Deposit 1 line — ` +
                 `the deposit was never typed. Approved via the pre-2026-05-09 backend-PUT path; the 5/9 refactor that ` +
                 `eliminates this pattern doesn't retroact, so the row is frozen with wrong books. Remediable: unapprove ` +
                 `via probeUnapprove(), then re-run through runDSSCommitGraph which types the deposit first and only ` +
                 `commits on strict-zero pass.`,
    };
  }

  if (depZero && ovsZero) {
    return {
      ...base,
      outcome:   'approved_zero_no_cash',
      diagnosis: `Healthy: row is Approved with $0 deposit and $0 over/short — no cash that day (likely all credit-card / Uber Eats). Nothing to remediate.`,
    };
  }

  if (!depZero && ovsZero) {
    return {
      ...base,
      outcome:   'clean',
      diagnosis: `Healthy: row is Approved, totalDeposit=$${dep.toFixed(2)}, overShort=$0. Strict-zero passed. Books reconcile.`,
    };
  }

  // Deposit typed AND non-zero overShort → operational variance at the
  // store. Not a code bug; surface to the manager.
  return {
    ...base,
    outcome:   'operational_variance',
    diagnosis: `Operational variance: row is Approved with totalDeposit=$${dep.toFixed(2)} but overShort=$${ovs.toFixed(2)}. ` +
               `The deposit WAS typed, so the books-entry mechanic worked. The variance reflects a real cash-count ` +
               `mismatch at the store (paidouts not captured, drawer count off, etc.). This is store-level operations, ` +
               `not a code bug — investigate at the location, not in the pipeline.`,
  };
}

// ─── Nodes ──────────────────────────────────────────────────────────────────

async function classifyEachRow(s: S): Promise<Partial<S>> {
  const classified = s.rawRows.map(classifyDSSRow);
  return { classified };
}

async function groupByOutcome(s: S): Promise<Partial<S>> {
  const counts = emptyCounts();
  for (const r of s.classified) counts[r.outcome] += 1;
  return { counts };
}

async function deriveRemediation(s: S): Promise<Partial<S>> {
  const remediation: RemediationItem[] = s.classified.map((r) => {
    // Best-guess expected deposit when phantom_shortage: |overShort|
    // is what R365's strict-zero would expect to close (since
    // totalDeposit=0, |overShort| ≈ |0 - expectedCash| = expectedCash).
    // This is a hint, not gospel — the runDSSCommitGraph re-derives
    // the real expectedDeposit from Toast at commit time.
    const expectedDepositHint = r.outcome === 'phantom_shortage' && r.overShort != null
      ? Math.abs(r.overShort)
      : null;
    let kind: RemediationKind;
    let note: string;
    switch (r.outcome) {
      case 'phantom_shortage':
        kind = 'unapprove_and_rerun';
        note = `Unapprove via probeUnapprove(date, location), then runDSSCommitGraph. Expected deposit ≈ $${expectedDepositHint?.toFixed(2)} (best guess from |overShort|; the commit graph will derive the real number from Toast).`;
        break;
      case 'operational_variance':
        kind = 'store_followup';
        note = `Store-level variance of $${r.overShort?.toFixed(2)}. Manager review at the location — not a pipeline action.`;
        break;
      case 'not_approved':
        kind = 'operator_review';
        note = `Not approved (${r.status}). Check why the pipeline didn't approve and whether store operations need to catch up before retry.`;
        break;
      case 'unclassifiable':
        kind = 'operator_review';
        note = `Audit row missing fields needed to classify. Re-scrape the R365 grid for this date.`;
        break;
      case 'clean':
      case 'approved_zero_no_cash':
      default:
        kind = 'none';
        note = `Healthy row, no action.`;
    }
    return {
      date:                r.date,
      location:            r.location,
      outcome:             r.outcome,
      kind,
      expectedDepositHint,
      note,
    };
  });
  return { remediation };
}

function buildSummary(s: S): string {
  const c = s.counts;
  const total = s.classified.length;
  const phantomDates = s.classified
    .filter(r => r.outcome === 'phantom_shortage')
    .map(r => r.date)
    .sort();
  const opDates = s.classified
    .filter(r => r.outcome === 'operational_variance')
    .map(r => r.date)
    .sort();
  const notApprDates = s.classified
    .filter(r => r.outcome === 'not_approved')
    .map(r => r.date)
    .sort();

  const lines: string[] = [];
  lines.push(`Audit ran over ${total} DSS rows.`);
  lines.push(``);
  lines.push(`Outcome counts:`);
  lines.push(`  • phantom_shortage      ${c.phantom_shortage}   (Approved with $0 deposit + non-zero overShort — books wrong, remediable)`);
  lines.push(`  • operational_variance  ${c.operational_variance}   (Approved + deposit typed but cash count doesn't tie — store-level issue)`);
  lines.push(`  • not_approved          ${c.not_approved}   (status ≠ Approved — pipeline refused or never ran)`);
  lines.push(`  • clean                 ${c.clean}   (Approved, deposit > 0, overShort = 0 — healthy)`);
  lines.push(`  • approved_zero_no_cash ${c.approved_zero_no_cash}   (Approved, $0 deposit, $0 overShort — no cash that day, healthy)`);
  lines.push(`  • unclassifiable        ${c.unclassifiable}   (missing fields — re-scrape needed)`);
  if (phantomDates.length > 0) {
    lines.push(``);
    lines.push(`Phantom-shortage dates needing unapprove + re-run-through-new-graph:`);
    for (const d of phantomDates) lines.push(`  • ${d}`);
  }
  if (opDates.length > 0) {
    lines.push(``);
    lines.push(`Operational-variance dates needing store-level review:`);
    for (const d of opDates) lines.push(`  • ${d}`);
  }
  if (notApprDates.length > 0) {
    lines.push(``);
    lines.push(`Not-approved dates (chronic backlog — operator review):`);
    for (const d of notApprDates.slice(0, 20)) lines.push(`  • ${d}`);
    if (notApprDates.length > 20) lines.push(`  …and ${notApprDates.length - 20} more`);
  }
  return lines.join('\n');
}

async function emitReport(s: S): Promise<Partial<S>> {
  return { summary: buildSummary(s) };
}

// ─── Graph ──────────────────────────────────────────────────────────────────

let compiled: ReturnType<ReturnType<typeof buildGraph>['compile']> | null = null;

function buildGraph() {
  return new StateGraph(State)
    .addNode('classify_each_row',  classifyEachRow)
    .addNode('group_by_outcome',   groupByOutcome)
    .addNode('derive_remediation', deriveRemediation)
    .addNode('emit_report',        emitReport)
    .addEdge(START,                'classify_each_row')
    .addEdge('classify_each_row',  'group_by_outcome')
    .addEdge('group_by_outcome',   'derive_remediation')
    .addEdge('derive_remediation', 'emit_report')
    .addEdge('emit_report',        END);
}

/**
 * Run the audit over a set of pre-loaded rows. Pure entry-point — the
 * caller is responsible for loading the rows (from Mongo, snapshot, or
 * live R365 grid). The audit is offline by design so it can be
 * forensically replayed against a snapshot without re-pulling state.
 */
export async function runDSSDepositAudit(rows: DSSRowForAudit[]): Promise<AuditReport> {
  if (!compiled) compiled = buildGraph().compile();
  const result = await compiled.invoke({ rawRows: rows } as S) as S;
  return {
    ranAt:       new Date(),
    rowCount:    rows.length,
    counts:      result.counts,
    rows:        result.classified,
    remediation: result.remediation,
    summary:     result.summary,
  };
}

/**
 * Convenience: filter the report to phantom-shortage rows only, with
 * their best-guess expected deposit. This is the manifest the
 * unapprove-and-rerun script consumes.
 */
export function phantomShortageManifest(report: AuditReport): Array<{
  date:                string;
  location:            string;
  expectedDepositHint: number;
}> {
  return report.remediation
    .filter((r) => r.kind === 'unapprove_and_rerun' && r.expectedDepositHint != null)
    .map((r) => ({
      date:                r.date,
      location:            r.location,
      expectedDepositHint: r.expectedDepositHint as number,
    }));
}
