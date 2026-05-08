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

// ─── Modal dismissal ────────────────────────────────────────────────────────
//
// R365 occasionally surfaces promotional modals (e.g. "Accounting 101")
// that overlay the DSS form and block all interaction. These are NOT part
// of the approve workflow. Dismissing them deterministically before the
// vision agent runs eliminates noise from the agent's screenshots and lets
// dry-run actually exercise the approve path (rather than spending 8 steps
// trying to dismiss a popup with no-op clicks).
//
// Strategy: try a small ordered list of safe selectors, all with short
// timeouts, and treat every failure as non-fatal. If nothing matches,
// proceed — the agent can still try.

const MODAL_DISMISS_PATTERNS: Array<{ description: string; selector: string }> = [
  { description: 'modal X button (aria-label="Close")',     selector: '[role="dialog"] button[aria-label*="close" i]' },
  { description: 'modal X button (aria-label="Dismiss")',   selector: '[role="dialog"] button[aria-label*="dismiss" i]' },
  { description: 'data-testid close',                       selector: '[role="dialog"] [data-testid*="close" i]' },
  { description: 'Bootstrap modal .close',                  selector: '.modal.show button.close, .modal.in button.close' },
  { description: 'Remind me later button',                  selector: 'button:has-text("Remind me later")' },
  { description: 'Skip button',                             selector: 'button:has-text("Skip")' },
  { description: 'Got it button',                           selector: 'button:has-text("Got it")' },
  { description: 'Maybe later button',                      selector: 'button:has-text("Maybe later")' },
  { description: 'Dismiss button',                          selector: 'button:has-text("Dismiss")' },
];

export async function dismissBlockingModals(page: Page): Promise<string[]> {
  const dismissed: string[] = [];

  for (const { description, selector } of MODAL_DISMISS_PATTERNS) {
    try {
      const locator = page.locator(selector).first();
      const visible = await locator.isVisible({ timeout: 500 }).catch(() => false);
      if (!visible) continue;
      await locator.click({ timeout: 2_000, force: false });
      dismissed.push(description);
      // Brief settle before checking the next pattern (the previous click
      // may have closed multiple stacked modals).
      await page.waitForTimeout(400);
    } catch {
      // Selector not found OR click intercepted — try the next pattern.
    }
  }

  // Fallback: press Escape once if anything still looks dialog-like.
  try {
    const stillOpen = await page.locator('[role="dialog"]').first().isVisible({ timeout: 200 }).catch(() => false);
    if (stillOpen) {
      await page.keyboard.press('Escape');
      dismissed.push('Escape key fallback');
      await page.waitForTimeout(400);
    }
  } catch {
    // ignore
  }

  return dismissed;
}
import { r365Login, getDSSFormUrls, fetchDSSStatusMap, writeDepositInPlace } from './dss-workflow.js';
import { runVisionApprove, type VisionApproveResult } from './vision-approve-agent.js';
import { makeScreenshotSink } from './screenshot-sink.js';
import {
  createPreview,
  consumePreview,
  getPreview,
  type PreviewedLocation,
} from './preview_store.js';
import { isApprovable, diffAccounting, type GateResult, type AccountingDiagnostics } from './approval-gates.js';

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
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
  });
  const context = await browser.newContext({
    viewport:  { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();

  const result: ApproveViaVisionResult = {
    mode:      input.mode,
    saved:     [],
    failed:    [],
    reasons:   {},
    agentRuns: {},
  };

  const perLocationRuns: PreviewedLocation[] = [];

  try {
    await r365Login(page);
    console.log(`[approve-via-vision] logged in for mode=${input.mode} date=${input.date}`);

    const formUrls = await getDSSFormUrls(page, input.date);

    for (const location of input.locations) {
      const formUrl = formUrls.get(location);
      if (!formUrl) {
        result.failed.push(location);
        result.reasons[location] = `no DSS row found for ${input.date} in R365 grid`;
        continue;
      }

      // Holds the gate result for this location so we can persist its
      // accounting snapshot into the PreviewBundle later.
      let thisLocationGate: GateResult | null = null;

      try {
        // ── ACCOUNTING GATE (runs in BOTH modes) ──────────────────────────
        //
        // Travis's standard: dry-run captures the accounting numbers as a
        // snapshot; commit re-runs the gate FRESH and refuses unless every
        // number matches the snapshot to the cent. Two-pass integrity check.
        //
        // Preview mode: never blocks the operator's review — capture the
        // snapshot (pass or fail) and persist it so commit can compare.
        // Operator sees the numbers in the preview UI and decides whether
        // to investigate before authorising the commit.
        //
        // Commit mode: refuses unless (a) gate passes fresh AND (b) every
        // diagnostic field matches the snapshot from preview. Drift → stale
        // preview, must re-preview.
        const gateResult: GateResult = await isApprovable({
          page,
          date:     input.date,
          location,
        });
        thisLocationGate = gateResult;

        if (input.mode === 'commit') {
          // (a) Fresh gate must pass.
          if (!gateResult.ok) {
            result.failed.push(location);
            result.reasons[location] = `gate failed (${gateResult.reasonCode}): ${gateResult.reason}`;
            console.log(`[approve-via-vision] ${location}: GATE BLOCKED — ${gateResult.reasonCode}`);
            continue;
          }

          // (b) Snapshot match: load preview's accounting and diff.
          const previewLoc = previewBundleForCommit?.locations.find(l => l.location === location);
          if (!previewLoc) {
            result.failed.push(location);
            result.reasons[location] = `commit refused: location not in preview bundle (this should be impossible — bug)`;
            continue;
          }
          if (!previewLoc.gateOk || !previewLoc.accounting) {
            result.failed.push(location);
            result.reasons[location] = `commit refused: preview's gate did not pass (${previewLoc.gateReasonCode}: ${previewLoc.gateReason}) — re-preview after fixing the underlying issue`;
            continue;
          }
          const drift = diffAccounting(previewLoc.accounting, gateResult.diagnostics);
          if (drift.length > 0) {
            const driftLines = drift.map(d => `  ${String(d.field)}: preview=${JSON.stringify(d.preview)} commit=${JSON.stringify(d.commit)}`).join('\n');
            result.failed.push(location);
            result.reasons[location] = `commit refused: ${drift.length} field(s) drifted between preview and commit — re-preview\n${driftLines}`;
            console.log(`[approve-via-vision] ${location}: SNAPSHOT DRIFT — ${drift.length} field(s) changed`);
            console.log(driftLines);
            continue;
          }

          console.log(`[approve-via-vision] ${location}: accounting gate PASSED + snapshot matches preview — net=$${gateResult.diagnostics.toastNetSales}`);

          // ── DEPOSIT WRITE ───────────────────────────────────────────────
          // Coherence verified the books tie internally; this step funds
          // R365's Deposit1 field with the Toast-computed cash amount BEFORE
          // the vision agent clicks Approve. Without this, R365 records
          // Deposit1=$0 and the row carries an over/short equal to the
          // unrecorded cash deposit (the bookkeeper-reported bug).
          //
          // The write is idempotent: if the operator already pre-filled
          // Deposit1 to the correct amount (matches Toast to the cent),
          // writeDepositInPlace returns noop=true and we proceed unchanged.
          // Any other failure (PUT rejected, echo mismatch, broken form)
          // refuses the commit with deposit_write_failed.
          const expectedDeposit = gateResult.diagnostics.fullDayDeposit ?? 0;
          const writeResult     = await writeDepositInPlace(page, formUrl, expectedDeposit);
          if (!writeResult.ok) {
            result.failed.push(location);
            result.reasons[location] = `commit refused (deposit_write_failed): ${writeResult.reason}`;
            console.log(`[approve-via-vision] ${location}: DEPOSIT WRITE FAILED — ${writeResult.reason}`);
            continue;
          }
          console.log(
            `[approve-via-vision] ${location}: deposit ${writeResult.noop ? 'OK (no-op)' : 'WRITTEN'} — ` +
            `Deposit1=$${writeResult.echoedDeposit?.toFixed(2)} ` +
            `dm_TotalDeposit=$${writeResult.echoedTotalDeposit?.toFixed(2)} ` +
            `dm_OverShort=${writeResult.echoedOverShort}` +
            (writeResult.journalBalanced != null
              ? `  [journal ${writeResult.journalBalanced ? '✓ balanced' : `⚠ off $${writeResult.journalDelta}`}; deposit line ${writeResult.depositLineFound ? '✓ found' : '✗ missing'}]`
              : ''),
          );
        } else {
          // Preview: log but never block. Operator reviews the snapshot in the UI.
          if (!gateResult.ok) {
            console.log(`[approve-via-vision] ${location}: preview gate would BLOCK commit — ${gateResult.reasonCode}: ${gateResult.reason}`);
          } else {
            console.log(`[approve-via-vision] ${location}: preview gate PASSED — net=$${gateResult.diagnostics.toastNetSales}`);
          }
        }

        await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
        await page.waitForTimeout(2_500);
        const frame = page.frames().find(f => /DailySalesSummary/i.test(f.url()));
        if (!frame) throw new Error('iframe did not load within 2.5s');

        // Deterministic pre-step: dismiss any promotional modals that block
        // the DSS form. Without this, dry-run can't get past the modal
        // (since clicks are no-ops) and live runs waste 1-2 vision steps.
        const dismissed = await dismissBlockingModals(page);
        if (dismissed.length > 0) {
          console.log(`[approve-via-vision] ${location}: dismissed modals via [${dismissed.join(', ')}]`);
          await page.waitForTimeout(800);
        }

        // Run the vision agent. dryRun=true on preview, false on commit.
        const agentRun = await runVisionApprove({
          page,
          context: { date: input.date, location },
          sink,
          dryRun:  input.mode === 'preview',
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

        if (input.mode === 'preview') {
          // Preview: agent's claim is recorded but never trusted. Both
          // 'approved' and 'already_approved' are reported as success in
          // the preview UI; the actual writing happens at commit.
          if (agentRun.status === 'failed') {
            result.failed.push(location);
            result.reasons[location] = agentRun.reason ?? 'agent reported failed';
          } else {
            result.saved.push(location);
            result.reasons[location] = `preview ${agentRun.status} (${agentRun.steps.length} steps; no R365 mutation)`;
          }
          continue;
        }

        // Commit: verify the grid AGREES with the agent's claim.
        // The single source of truth for "did this approve?" is R365 itself.
        if (agentRun.status === 'failed') {
          result.failed.push(location);
          result.reasons[location] = `vision agent failed: ${agentRun.reason ?? 'unknown'}`;
          continue;
        }

        // Wait for R365 to settle the new state, then re-pull the grid.
        await page.waitForTimeout(2_000);
        let gridStatus: string | null = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          const gridMap = await fetchDSSStatusMap(page, input.date);
          const row = gridMap.get(location);
          gridStatus = row?.approvalStatus ?? null;
          if (gridStatus && gridStatus.toLowerCase() === 'approved') break;
          if (attempt < 3) await page.waitForTimeout(3_000);
        }

        result.gridVerification = result.gridVerification ?? {};
        result.gridVerification[location] = {
          approvalStatus: gridStatus ?? 'unknown',
          verifiedAt:     new Date().toISOString(),
        };

        if (gridStatus && gridStatus.toLowerCase() === 'approved') {
          result.saved.push(location);
          result.reasons[location] = `verified Approved in R365 grid (agent: ${agentRun.status}, ${agentRun.steps.length} steps)`;
        } else if (agentRun.status === 'already_approved' && (!gridStatus || gridStatus.toLowerCase() === 'unknown')) {
          // Agent reported already-approved but grid lookup couldn't confirm.
          // Treat as failed — better to surface the ambiguity than to lie.
          result.failed.push(location);
          result.reasons[location] = `agent claimed already_approved but grid status was ${gridStatus ?? 'not found'} — manual verification needed`;
        } else {
          result.failed.push(location);
          result.reasons[location] = `agent claimed ${agentRun.status} but R365 grid still shows ${gridStatus ?? 'not found'} — verification mismatch`;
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
}
