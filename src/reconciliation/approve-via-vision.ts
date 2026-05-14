// Glue between the pure vision-approve agent and the DSS reconciliation
// pipeline.
//
// Two modes:
//   • 'preview' — runs the agent in dryRun. Click() is a no-op. Captures
//     the full screenshot trail + reasoning. Persists a PreviewBundle.
//     Returns previewId. NOTHING in R365 is mutated.
//
//   • 'commit' — requires a non-consumed previewId. Re-runs the agent LIVE
//     against the current R365 page state (we re-screenshot fresh; we do
//     not blindly replay coordinates because the UI may have shifted).
//     After the agent's done(), an INDEPENDENT grid-verification pulls
//     the row's ApprovalStatus and only then is the audit log marked
//     'saved'. The agent's done(status='approved') is treated as a CLAIM,
//     not as truth.
//
// Login + frame handling reuses the existing helpers in dss-workflow.ts
// so we don't drift from the rest of the reconciliation flow.

import { chromium, type Page } from 'playwright';

import { r365Login, getDSSFormUrls, dismissBlockingModals, DssGridUnavailable } from './dss-workflow.js';
import { withR365Lock } from '../r365/lock.js';
import { runDSSCommitGraph } from './dss-commit-graph.js';
import { runVisionApprove, type VisionApproveResult } from './vision-approve-agent.js';
import { makeScreenshotSink } from './screenshot-sink.js';
import {
  createPreview,
  consumePreview,
  getPreview,
  type PreviewedLocation,
} from './preview_store.js';
import { isApprovable, type GateResult } from './approval-gates.js';

// ─── Types ──────────────────────────────────────────────────────────────────

export type ApproveMode = 'preview' | 'commit';

export interface ApproveUser {
  userId: string;
  name:   string;
  email:  string;
}

export interface ApproveViaVisionInput {
  mode:      ApproveMode;
  date:      string;                       // YYYY-MM-DD
  locations: string[];
  user:      ApproveUser;
  /** Required when mode='commit'. The preview must be unconsumed + unexpired. */
  previewId?: string;
  /** Override the default TTL for previews. Default: 15 minutes. */
  previewTtlMinutes?: number;
}

export interface ApproveViaVisionResult {
  mode:                ApproveMode;
  /** Populated when mode='preview'. */
  previewId?:          string;
  /** Locations whose approval (or already_approved) is verified. */
  saved:               string[];
  /** Locations that did not reach Approved status — including agent failures. */
  failed:              string[];
  /** Per-location reason: success message OR failure detail. */
  reasons:             Record<string, string>;
  /** Per-location agent run summary, only populated for completed runs. */
  agentRuns:           Record<string, VisionApproveResult>;
  /** Per-location grid-verification result (commit mode only). */
  gridVerification?:   Record<string, { approvalStatus: string; verifiedAt: string }>;
}

// ─── Public entry ───────────────────────────────────────────────────────────

const DEFAULT_PREVIEW_TTL_MINUTES = 15;

export async function approveViaVision(input: ApproveViaVisionInput): Promise<ApproveViaVisionResult> {
  // Loaded preview bundle (commit mode only) — used for the snapshot diff.
  let previewBundleForCommit: Awaited<ReturnType<typeof getPreview>> | null = null;

  if (input.mode === 'commit') {
    if (!input.previewId) {
      throw new Error('commit mode requires a previewId from a recent /preview run');
    }
    const preview = await getPreview(input.previewId);
    if (!preview) throw new Error(`previewId ${input.previewId} not found`);
    if (preview.consumed) throw new Error(`previewId ${input.previewId} has already been consumed`);
    if (preview.ttlAt.getTime() <= Date.now()) {
      throw new Error(`previewId ${input.previewId} has expired — please re-preview`);
    }
    if (preview.date !== input.date) {
      throw new Error(`previewId date mismatch: preview was for ${preview.date}, commit is for ${input.date}`);
    }
    const previewedLocations = new Set(preview.locations.map(p => p.location));
    for (const loc of input.locations) {
      if (!previewedLocations.has(loc)) {
        throw new Error(`location ${loc} was not in preview ${input.previewId}`);
      }
    }
    previewBundleForCommit = preview;
    // Atomic consume — fails if already consumed by a concurrent commit.
    const ok = await consumePreview(input.previewId, input.user.userId);
    if (!ok) throw new Error(`failed to consume previewId ${input.previewId} (race or expiry)`);
  }

  const sink = makeScreenshotSink();

  const result: ApproveViaVisionResult = {
    mode:      input.mode,
    saved:     [],
    failed:    [],
    reasons:   {},
    agentRuns: {},
  };

  const perLocationRuns: PreviewedLocation[] = [];

  // Process-level R365 mutex — see src/r365/lock.ts. Serializes against the
  // approve endpoint, poller, and probes so we don't race on the shared
  // R365 session cookies (the 2026-05-13 Islamorada flake mechanism).
  return await withR365Lock(`${input.mode} ${input.date} [${input.locations.join(',')}]`, async () => {
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
  });
  const context = await browser.newContext({
    viewport:  { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();

  try {
    await r365Login(page);
    console.log(`[approve-via-vision] logged in for mode=${input.mode} date=${input.date}`);

    // getDSSFormUrls now throws DssGridUnavailable when the grid never
    // loaded (infrastructure flake), distinct from a Map entry simply
    // missing (the row legitimately doesn't exist for this date). Map all
    // locations to a clear infra reason in the flake case so the operator
    // doesn't get a misleading "no DSS row found" message.
    let formUrls: Map<string, string>;
    try {
      formUrls = await getDSSFormUrls(page, input.date);
    } catch (gridErr: any) {
      if (gridErr instanceof DssGridUnavailable) {
        console.error(`[approve-via-vision] DSS grid unavailable for ${input.mode} date=${input.date}: ${gridErr.message}`);
        for (const location of input.locations) {
          result.failed.push(location);
          result.reasons[location] = `DSS grid did not load (safe to retry): ${gridErr.message}`;
        }
        return result;
      }
      throw gridErr;
    }

    for (const location of input.locations) {
      const formUrl = formUrls.get(location);
      if (!formUrl) {
        result.failed.push(location);
        result.reasons[location] = `no DSS row found for ${input.date} in R365 grid (grid loaded; row not present)`;
        continue;
      }

      // Holds the gate result for this location so we can persist its
      // accounting snapshot into the PreviewBundle later.
      let thisLocationGate: GateResult | null = null;

      try {
        if (input.mode === 'preview') {
          // ── PREVIEW PATH (still imperative — see comment below) ──────────
          //
          // Preview's job is to (a) compute and persist an accounting
          // snapshot for the operator to review and (b) exercise the vision
          // agent in dryRun=true so the screenshot trail is captured for
          // the UI. It does NOT mutate R365. The full DSS commit-path
          // refactor (2026-05-09) moved the commit branch into a LangGraph
          // state machine so that every transition is explicit; preview
          // stays imperative because there's only one branch and no
          // multi-step state to coordinate.
          const gateResult: GateResult = await isApprovable({ page, date: input.date, location });
          thisLocationGate = gateResult;
          if (!gateResult.ok) {
            console.log(`[approve-via-vision] ${location}: preview gate would BLOCK commit — ${gateResult.reasonCode}: ${gateResult.reason}`);
          } else {
            console.log(`[approve-via-vision] ${location}: preview gate PASSED — net=$${gateResult.diagnostics.toastNetSales}`);
          }

          await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
          await page.waitForTimeout(2_500);
          const frame = page.frames().find(f => /DailySalesSummary/i.test(f.url()));
          if (!frame) throw new Error('iframe did not load within 2.5s');

          const dismissed = await dismissBlockingModals(page);
          if (dismissed.length > 0) {
            console.log(`[approve-via-vision] ${location}: dismissed modals via [${dismissed.join(', ')}]`);
            await page.waitForTimeout(800);
          }

          const agentRun = await runVisionApprove({
            page,
            context: { date: input.date, location },
            sink,
            dryRun:  true,
          });
          result.agentRuns[location] = agentRun;

          perLocationRuns.push({
            location,
            status:          agentRun.status,
            reason:          agentRun.reason,
            steps:           agentRun.steps,
            inputTokens:     agentRun.inputTokens,
            outputTokens:    agentRun.outputTokens,
            cacheReadTokens: agentRun.cacheReadTokens,
            durationMs:      agentRun.durationMs,
            gateOk:          thisLocationGate?.ok ?? null,
            gateReasonCode:  thisLocationGate?.reasonCode ?? null,
            gateReason:      thisLocationGate?.reason,
            accounting:      thisLocationGate?.diagnostics ?? null,
          });

          if (agentRun.status === 'failed') {
            result.failed.push(location);
            result.reasons[location] = agentRun.reason ?? 'agent reported failed';
          } else {
            result.saved.push(location);
            result.reasons[location] = `preview ${agentRun.status} (${agentRun.steps.length} steps; no R365 mutation)`;
          }
          continue;
        }

        // ── COMMIT PATH (LangGraph state machine) ────────────────────────
        //
        // Every transition is a typed edge: gate → preview-diff →
        // record-audit → navigate → vision-type-deposit → verify-journal-
        // line → vision-approve → verify-grid → complete-audit. Failures
        // at any node short-circuit to complete-audit (failed) instead of
        // continuing along the happy path. This replaces an imperative
        // chain that allowed silent regressions like the 2026-05-09
        // deposit_line_missing one.
        const previewLoc = previewBundleForCommit?.locations.find(l => l.location === location);
        if (!previewLoc) {
          result.failed.push(location);
          result.reasons[location] = `commit refused: location not in preview bundle (impossible — bug)`;
          continue;
        }
        if (!previewLoc.gateOk || !previewLoc.accounting) {
          result.failed.push(location);
          result.reasons[location] = `commit refused: preview's gate did not pass (${previewLoc.gateReasonCode}: ${previewLoc.gateReason}) — re-preview after fixing the underlying issue`;
          continue;
        }

        const graphResult = await runDSSCommitGraph({
          date:                input.date,
          location,
          formUrl,
          user:                input.user,
          page,
          sink,
          previewedAccounting: previewLoc.accounting,
          source:              'per-row',
          bulkBatchId:         null,
          bulkBatchSize:       1,
        });

        if (graphResult.approveRun) {
          result.agentRuns[location] = graphResult.approveRun;
        }
        result.gridVerification = result.gridVerification ?? {};
        result.gridVerification[location] = {
          approvalStatus: graphResult.finalApprovalStatus ?? 'unknown',
          verifiedAt:     new Date().toISOString(),
        };

        if (graphResult.outcome === 'saved') {
          result.saved.push(location);
          result.reasons[location] = graphResult.reason;
          console.log(`[approve-via-vision] ${location}: ✓ ${graphResult.reason}`);
        } else {
          result.failed.push(location);
          result.reasons[location] = `commit refused (${graphResult.reasonCode}): ${graphResult.reason}`;
          console.log(`[approve-via-vision] ${location}: ✗ ${graphResult.reasonCode} — ${graphResult.reason.slice(0, 200)}`);
        }
      } catch (locErr: any) {
        result.failed.push(location);
        result.reasons[location] = locErr?.message ?? String(locErr);

        // Capture whatever gate state we got before the throw so the
        // preview bundle still records this location's gate snapshot
        // (even if vision steps are absent).
        if (input.mode === 'preview') {
          perLocationRuns.push({
            location,
            status:          'failed',
            reason:          locErr?.message ?? String(locErr),
            steps:           [],
            inputTokens:     0,
            outputTokens:    0,
            cacheReadTokens: 0,
            durationMs:      0,
            gateOk:          thisLocationGate?.ok ?? null,
            gateReasonCode:  thisLocationGate?.reasonCode ?? null,
            gateReason:      thisLocationGate?.reason,
            accounting:      thisLocationGate?.diagnostics ?? null,
          });
        }
      }
    }

    if (input.mode === 'preview') {
      const previewId = await createPreview({
        date:             input.date,
        generatedBy:      input.user.userId,
        generatedByName:  input.user.name,
        generatedByEmail: input.user.email,
        locations:        perLocationRuns,
        ttlMinutes:       input.previewTtlMinutes ?? DEFAULT_PREVIEW_TTL_MINUTES,
      });
      result.previewId = previewId;
    }

    return result;
  } finally {
    await browser.close().catch(() => {});
  }
  }); // withR365Lock
}
