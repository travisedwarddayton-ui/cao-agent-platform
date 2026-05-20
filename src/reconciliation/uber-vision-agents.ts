// Vision agents for the Uber Eats reconciliation pipeline.
//
// All R365 interaction happens through vision agents — Claude reads a
// screenshot, decides what to click/type, and the driver dispatches
// page.mouse.click(x,y) / page.keyboard.type(...) by pixel. There are
// NO selectors, NO DOM reads, NO deep-link URLs into R365 forms.
//
// Travis directive 2026-05-15 (see memory `feedback-r365-vision-only`):
// "Fix the LangGraph. you shall remove all R365 based api."
//
// The only Playwright primitives the driver may use:
//   - page.screenshot()              → feeds the vision agent
//   - page.mouse.click(x, y)         → CLICK_TOOL
//   - page.keyboard.type(text)       → TYPE_TOOL
//   - page.keyboard.press(key)       → KEY_TOOL
//   - page.goto(R365_HOME_URL)       → land on home (never deep-link)
//
// FORBIDDEN: page.fill, page.locator(...).click(), page.locator(...).check(),
// page.locator(...).innerText(), page.$eval, page.$$eval, CSS/XPath selectors,
// deep-link form URLs.
//
// This file exports one vision agent per R365 operation the driver needs:
//   - runVisionScrapeUemPayout       → UEM Pay-breakdown (Uber Eats Manager, NOT R365)
//   - runVisionLogin                 → R365 login form
//   - runVisionOpenBd                → Create → Banking → Deposit menu trail + BD number capture
//   - runVisionSetBdField            → Checking Account / Location / Date setters
//   - runVisionScrapeUndeposited     → enumerate UberEats undeposited rows
//   - runVisionTickUndepositedRows   → tick checkboxes for named rows
//   - runVisionAddAdjustment         → Adjustments tab account-autocomplete + amount + Add
//   - runVisionReadDepositTotal      → read the form's Deposit Total
//   - runVisionApproveBd             → click Approve → wait for green banner
//   - runVisionUnapprove             → reverse an Approved BD
//   - runVisionScrapeBdList          → enumerate the Bank Deposits list grid

import Anthropic from '@anthropic-ai/sdk';
import type { Page } from 'playwright';

import type { ScreenshotSink, VisionStep } from './vision-approve-agent.js';
import { runVisionLoop } from './vision-approve-agent.js';
import type { AdjustmentRow, UberPayout, UndepositedRow } from './uber-commit-types.js';

const DEFAULT_MODEL              = 'claude-sonnet-4-6';
const DEFAULT_MAX_STEPS_SCRAPE   = 4;
const DEFAULT_MAX_STEPS_FIELD    = 12;
const DEFAULT_MAX_STEPS_APPROVE  = 6;
const DEFAULT_MAX_STEPS_LOGIN    = 8;
const DEFAULT_MAX_STEPS_OPEN_BD  = 14;
// 2026-05-19: bumped 8→16. With scroll added the agent now needs:
//   click filter (1) + scroll-find UberEats (1-3) + check box (1) + uncheck
//   others (1-2) + apply (1) + read N rows + done (1). 8 wasn't enough.
const DEFAULT_MAX_STEPS_UNDEP    = 16;
const DEFAULT_MAX_STEPS_TICK     = 14;
const DEFAULT_MAX_STEPS_ADJ      = 10;
const DEFAULT_MAX_STEPS_TOTAL    = 3;
const DEFAULT_MAX_STEPS_UNAPP    = 6;
const DEFAULT_MAX_STEPS_BD_LIST  = 25;

let _anthropic: Anthropic | null = null;
function defaultAnthropic(): Anthropic {
  if (!_anthropic) {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new Error('ANTHROPIC_API_KEY is required for uber-vision-agents');
    }
    // maxRetries: 0 — the SDK defaults to 2 retries on timeout. That stacks
    // 3× the 45s per-call timeout into a ~2.3-minute hang before the vision
    // loop sees the failure. Retries are owned by the LangGraph (recover_refresh
    // for login, retry nodes elsewhere) so disabling them here keeps fail-fast
    // semantics and lets the graph make the recovery decision with intent.
    _anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0 });
  }
  return _anthropic;
}

// ─── Shared tool definitions ────────────────────────────────────────────────

const CLICK_TOOL: Anthropic.Tool = {
  name: 'click',
  description: 'Click at viewport coordinates (0-indexed from top-left).',
  input_schema: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x', 'y'] },
};
const WAIT_TOOL: Anthropic.Tool = {
  name: 'wait_ms',
  description: 'Pause for UI updates. Values above 2000 are clamped.',
  input_schema: { type: 'object', properties: { ms: { type: 'number' } }, required: ['ms'] },
};
const TYPE_TOOL: Anthropic.Tool = {
  name: 'type',
  description: 'Triple-click input field at (x,y) and type `value` via real keyboard events. Use this to fill any text input. Max length 64.',
  input_schema: {
    type: 'object',
    properties: { x: { type: 'number' }, y: { type: 'number' }, value: { type: 'string', maxLength: 64 } },
    required: ['x', 'y', 'value'],
  },
};
const KEY_TOOL: Anthropic.Tool = {
  name: 'key',
  description: 'Press a single keyboard key (Enter, Tab, Escape, Backspace, ArrowDown, ArrowUp, Delete). Use Tab to commit autocomplete bindings, Escape to dismiss modals.',
  input_schema: {
    type: 'object',
    properties: {
      key: { type: 'string', enum: ['Enter', 'Tab', 'Escape', 'Backspace', 'ArrowDown', 'ArrowUp', 'Delete'] },
    },
    required: ['key'],
  },
};
// 2026-05-19: Added after Pinecrest's undeposited-scrape failed because the
// vision agent hallucinated a `scroll` tool. R365's Payment-Method filter
// popup commonly has 8+ tender types (DoorDash, Deposit 1 Amount, Cash, …)
// and UberEats lives off-screen on many bakeries — agents need real scroll
// to find it. Implements page.mouse.wheel() relative to (x,y) hover point.
const SCROLL_TOOL: Anthropic.Tool = {
  name: 'scroll',
  description: 'Scroll the page or a scrollable element at (x,y) by `pixels` along the vertical axis. Positive pixels scroll DOWN, negative scrolls UP. Mouse moves to (x,y) first, then wheel-scrolls — useful for scrolling INSIDE a popup/dropdown/grid rather than the whole page. Typical pixels=200-400 per call. Clamped to ±2000.',
  input_schema: {
    type: 'object',
    properties: {
      x:      { type: 'number' },
      y:      { type: 'number' },
      pixels: { type: 'number', description: 'Vertical scroll amount in pixels. Positive=down, negative=up.' },
    },
    required: ['x', 'y', 'pixels'],
  },
};

// ─── Shared bespoke loop with capture tools ─────────────────────────────────
//
// The shared `runVisionLoop` only knows click / type / wait_ms / done. Several
// R365 agents need additional "report" tools that capture structured data
// (e.g. report_payout, report_bd_number, report_row). This local loop adds
// support for arbitrary capture-tool dispatchers while preserving the same
// audit-trail shape (steps recorded, screenshot uri per step, token tally).

interface CaptureToolHandler {
  tool: Anthropic.Tool;
  /** Called when the agent invokes this tool. Return a string for the
   *  tool_result that goes back to Claude on the next turn. Throw to abort. */
  handle: (input: Record<string, unknown>) => string;
}

interface CaptureLoopOptions {
  page:               Page;
  context:            { date: string; location: string };
  sink:               ScreenshotSink;
  maxSteps:           number;
  model:              string;
  anthropic:          Anthropic;
  systemPrompt:       string;
  /** Standard action tools (click, type, wait_ms, key). */
  actionTools:        Anthropic.Tool[];
  /** Capture tools — report_* etc. — with their dispatchers. */
  captureTools:       CaptureToolHandler[];
  /** The terminal `done` tool definition. */
  doneTool:           Anthropic.Tool;
  validDoneStatuses:  Set<string>;
  fallbackStatus:     string;
  screenshotTag:      string;
}

interface CaptureLoopResult {
  status: string;
  reason?: string;
  steps: VisionStep[];
  inputTokens: number;
  outputTokens: number;
}

async function runVisionCaptureLoop(opts: CaptureLoopOptions): Promise<CaptureLoopResult> {
  const steps:    VisionStep[]              = [];
  const messages: Anthropic.MessageParam[]  = [];
  let inputTokens = 0;
  let outputTokens = 0;
  const allTools = [...opts.actionTools, ...opts.captureTools.map(c => c.tool), opts.doneTool];
  const tag = opts.screenshotTag;

  console.log(`[vision-loop ${tag}] start maxSteps=${opts.maxSteps} tools=[${allTools.map(t => t.name).join(',')}]`);

  for (let stepIndex = 1; stepIndex <= opts.maxSteps; stepIndex++) {
    const stepStart = Date.now();
    console.log(`[vision-loop ${tag}] step ${stepIndex}/${opts.maxSteps} screenshot…`);

    // 60s screenshot timeout (default 30s was too tight for R365's egress
    // from Cloud Run us-east4). If it fails — usually because an in-flight
    // navigation is preventing the snap — REACTIVELY call window.stop()
    // and retry once. Calling window.stop() PREEMPTIVELY (prior bug
    // 23:30:52 Hollywood) halts R365's still-in-progress OIDC redirect and
    // freezes the page at the root URL forever, so it must only fire on
    // demonstrated need.
    let shot: Buffer;
    try {
      shot = await opts.page.screenshot({ type: 'png', fullPage: false, timeout: 60_000 });
    } catch (err: any) {
      console.log(`[vision-loop ${tag}] step ${stepIndex} screenshot timed out (${err?.message ?? err}); calling window.stop() and retrying once…`);
      try {
        await opts.page.evaluate(() => { try { window.stop(); } catch {} });
        shot = await opts.page.screenshot({ type: 'png', fullPage: false, timeout: 60_000 });
      } catch (err2: any) {
        console.log(`[vision-loop ${tag}] step ${stepIndex} SCREENSHOT FAILED after window.stop retry: ${err2?.message ?? err2}`);
        return { status: opts.fallbackStatus, reason: `screenshot failed step ${stepIndex}: ${err2?.message ?? err2}`, steps, inputTokens, outputTokens };
      }
    }
    const fname = `${opts.context.date}-${opts.context.location.replace(/\s+/g, '_')}-${opts.screenshotTag}-step${stepIndex}.png`;
    let uri: string;
    try {
      uri = await opts.sink.save(fname, shot);
    } catch (err: any) {
      console.log(`[vision-loop ${tag}] step ${stepIndex} SINK FAILED: ${err?.message ?? err}`);
      return { status: opts.fallbackStatus, reason: `sink.save failed step ${stepIndex}: ${err?.message ?? err}`, steps, inputTokens, outputTokens };
    }
    console.log(`[vision-loop ${tag}] step ${stepIndex} screenshot=${shot.length}B url=${opts.page.url().slice(0, 80)} anthropic-call…`);

    messages.push({
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: shot.toString('base64') } },
        { type: 'text',  text: `Step ${stepIndex} of ${opts.maxSteps}. Decide the next action.` },
      ],
    });

    let resp: Anthropic.Message;
    try {
      // 90s timeout per Anthropic call — aligned with the bakery flow's
      // patience profile (dss-workflow.ts r365Login waits up to 240s for
      // R365's password form). Vision-tool calls historically run 2-8s
      // happy-path, but Cloud Run → Anthropic latency spikes can push a
      // single call past 45s without indicating a hang. 90s is the
      // smallest ceiling that won't truncate a legitimately slow call.
      // SDK-level retries are disabled (maxRetries:0) so this 90s is the
      // hard per-call budget; the LangGraph's recover_refresh owns the
      // higher-level retry.
      resp = await opts.anthropic.messages.create({
        model:      opts.model,
        max_tokens: 1024,
        tools:      allTools,
        system: [{ type: 'text', text: opts.systemPrompt, cache_control: { type: 'ephemeral' } }],
        messages,
      }, { timeout: 90_000 });
    } catch (err: any) {
      console.log(`[vision-loop ${tag}] step ${stepIndex} ANTHROPIC FAILED: ${err?.message ?? err}`);
      return { status: opts.fallbackStatus, reason: `Anthropic API error step ${stepIndex}: ${err.message ?? err}`, steps, inputTokens, outputTokens };
    }

    inputTokens  += resp.usage.input_tokens;
    outputTokens += resp.usage.output_tokens;
    console.log(`[vision-loop ${tag}] step ${stepIndex} anthropic ok in=${resp.usage.input_tokens} out=${resp.usage.output_tokens} dt=${Date.now() - stepStart}ms`);

    const textBlock     = resp.content.find((b): b is Anthropic.TextBlock => b.type === 'text');
    const toolUseBlocks = resp.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
    const reasoning     = textBlock?.text?.trim() ?? '';

    if (toolUseBlocks.length === 0) {
      return { status: opts.fallbackStatus, reason: `Step ${stepIndex}: no tool_use. Text="${reasoning.slice(0, 200)}"`, steps, inputTokens, outputTokens };
    }

    // 2026-05-18 cycle 16: agents (especially scrape_undeposited reporting
    // many rows in one turn) call multiple tools per response. Anthropic's
    // strict invariant: every tool_use block in an assistant message must
    // be answered by a tool_result block in the NEXT user message. Earlier
    // implementation only processed the first tool_use, orphaning the rest
    // and crashing the next API call with HTTP 400. Process ALL tool_uses
    // sequentially, collect every tool_result, and emit them together.
    messages.push({ role: 'assistant', content: resp.content });

    const toolResults: Anthropic.MessageParam['content'] = [];
    let doneResult: { status: string; reason?: string } | null = null;

    for (const toolUseBlock of toolUseBlocks) {
      const step: VisionStep = {
        index:         stepIndex,
        tool:          toolUseBlock.name as VisionStep['tool'],
        params:        (toolUseBlock.input as Record<string, unknown>) ?? {},
        reasoning,
        screenshotUri: uri,
        executedAt:    new Date().toISOString(),
      };
      steps.push(step);

      const paramSummary = JSON.stringify(toolUseBlock.input ?? {}).slice(0, 160);
      console.log(`[vision-loop ${tag}] step ${stepIndex} tool=${toolUseBlock.name} params=${paramSummary} :: ${reasoning.slice(0, 160)}`);

      // Terminal: done. Record but still emit a tool_result so the assistant
      // message stays well-formed; we return after the loop.
      if (toolUseBlock.name === opts.doneTool.name) {
        const input  = toolUseBlock.input as { status?: string; reason?: string };
        const status = input.status && opts.validDoneStatuses.has(input.status) ? input.status : opts.fallbackStatus;
        console.log(`[vision-loop ${tag}] step ${stepIndex} DONE status=${status} reason="${(input.reason ?? '').slice(0, 200)}"`);
        doneResult = { status, reason: input.reason };
        toolResults.push({ type: 'tool_result', tool_use_id: toolUseBlock.id, content: 'done acknowledged' });
        continue;
      }

      // Capture tool dispatch.
      const capture = opts.captureTools.find(c => c.tool.name === toolUseBlock.name);
      if (capture) {
        let result: string;
        try {
          result = capture.handle((toolUseBlock.input as Record<string, unknown>) ?? {});
        } catch (err: any) {
          return { status: opts.fallbackStatus, reason: `capture(${toolUseBlock.name}) threw: ${err?.message ?? err}`, steps, inputTokens, outputTokens };
        }
        toolResults.push({ type: 'tool_result', tool_use_id: toolUseBlock.id, content: result });
        continue;
      }

      // Action: click.
      if (toolUseBlock.name === 'click') {
        const input = toolUseBlock.input as { x?: number; y?: number };
        const x = Number(input.x), y = Number(input.y);
        let result: string;
        if (!Number.isFinite(x) || !Number.isFinite(y)) result = 'error: bad coords';
        else {
          try { await opts.page.mouse.click(x, y); await opts.page.waitForTimeout(600); result = `clicked (${x},${y})`; }
          catch (err: any) { result = `click threw: ${err.message ?? err}`; }
        }
        toolResults.push({ type: 'tool_result', tool_use_id: toolUseBlock.id, content: result });
        continue;
      }

      // Action: type — triple-click + keyboard.type, no selectors.
      if (toolUseBlock.name === 'type') {
        const input = toolUseBlock.input as { x?: number; y?: number; value?: string };
        const x = Number(input.x), y = Number(input.y);
        const val = String(input.value ?? '');
        let result: string;
        if (!Number.isFinite(x) || !Number.isFinite(y)) result = 'error: bad coords';
        else if (val.length === 0 || val.length > 64) result = `error: value length ${val.length} not in [1, 64]`;
        else {
          try {
            await opts.page.mouse.click(x, y, { clickCount: 3 });
            await opts.page.waitForTimeout(150);
            await opts.page.keyboard.type(val);
            await opts.page.waitForTimeout(400);
            result = `typed "${val}" at (${x},${y})`;
          } catch (err: any) { result = `type threw: ${err.message ?? err}`; }
        }
        toolResults.push({ type: 'tool_result', tool_use_id: toolUseBlock.id, content: result });
        continue;
      }

      // Action: key press.
      if (toolUseBlock.name === 'key') {
        const input = toolUseBlock.input as { key?: string };
        const key = String(input.key ?? '');
        let result: string;
        try { await opts.page.keyboard.press(key); await opts.page.waitForTimeout(400); result = `pressed ${key}`; }
        catch (err: any) { result = `key threw: ${err.message ?? err}`; }
        toolResults.push({ type: 'tool_result', tool_use_id: toolUseBlock.id, content: result });
        continue;
      }

      // Action: wait_ms.
      if (toolUseBlock.name === 'wait_ms') {
        const ms = Math.max(0, Math.min(2000, Number((toolUseBlock.input as any).ms) || 0));
        await opts.page.waitForTimeout(ms);
        toolResults.push({ type: 'tool_result', tool_use_id: toolUseBlock.id, content: `waited ${ms}ms` });
        continue;
      }

      // Action: scroll. page.mouse.wheel() at the hover point. Allows the
      // agent to scroll INSIDE a popup/dropdown/grid rather than the whole
      // page — critical for R365 filter popups where the desired tender
      // type (e.g. UberEats) lives below the fold.
      if (toolUseBlock.name === 'scroll') {
        const input = toolUseBlock.input as { x?: number; y?: number; pixels?: number };
        const x      = Number(input.x);
        const y      = Number(input.y);
        const pixels = Math.max(-2000, Math.min(2000, Number(input.pixels) || 0));
        let result: string;
        if (!Number.isFinite(x) || !Number.isFinite(y)) result = 'error: bad coords';
        else if (pixels === 0)                          result = 'error: pixels must be non-zero';
        else {
          try {
            await opts.page.mouse.move(x, y);
            await opts.page.mouse.wheel(0, pixels);
            await opts.page.waitForTimeout(400);
            result = `scrolled (${x},${y}) by ${pixels}px`;
          } catch (err: any) { result = `scroll threw: ${err.message ?? err}`; }
        }
        toolResults.push({ type: 'tool_result', tool_use_id: toolUseBlock.id, content: result });
        continue;
      }

      // Unknown tool — record an error tool_result to keep invariants but
      // we'll bail after this batch.
      toolResults.push({ type: 'tool_result', tool_use_id: toolUseBlock.id, content: `error: unknown tool ${toolUseBlock.name}`, is_error: true });
    }

    messages.push({ role: 'user', content: toolResults });

    if (doneResult) {
      return { status: doneResult.status, reason: doneResult.reason, steps, inputTokens, outputTokens };
    }

    // If a batch contained an unknown tool but no done(), surface that now —
    // we already wrote tool_results so invariants are intact, but continuing
    // is pointless.
    const unknown = toolUseBlocks.find(t =>
      t.name !== opts.doneTool.name &&
      !opts.captureTools.find(c => c.tool.name === t.name) &&
      !['click','type','key','wait_ms'].includes(t.name));
    if (unknown) {
      return { status: opts.fallbackStatus, reason: `unknown tool: ${unknown.name}`, steps, inputTokens, outputTokens };
    }
  }

  return { status: opts.fallbackStatus, reason: `step cap (${opts.maxSteps}) reached without done()`, steps, inputTokens, outputTokens };
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. UEM Pay-breakdown scrape (vision) — NOT R365, but lives here for symmetry
// ═══════════════════════════════════════════════════════════════════════════

export interface VisionScrapeUemPayoutOptions {
  page:       Page;
  sink:       ScreenshotSink;
  runId:      string;
  maxSteps?:  number;
  model?:     string;
  anthropic?: Anthropic;
}

export type VisionScrapeUemPayoutResult =
  | { status: 'scraped';   payout: UberPayout;          steps: VisionStep[] }
  | { status: 'failed';    reason: string;              steps: VisionStep[] };

const TOOL_REPORT_PAYOUT: Anthropic.Tool = {
  name: 'report_payout',
  description: 'Report the Pay breakdown values you read from the UEM Payouts page. Call this once you have all required fields visible in a single screenshot.',
  input_schema: {
    type: 'object',
    properties: {
      totalPayout:                   { type: 'number' },
      earnings:                      { type: 'number' },
      marketing:                     { type: 'number' },
      uberFees:                      { type: 'number' },
      netOrderErrorAdjustments:      { type: 'number' },
      netTaxes:                      { type: 'number' },
      taxOnEarnings:                 { type: 'number' },
      taxOnNetOrderErrorAdjustments: { type: 'number' },
      marketplaceFacilitatorTax:     { type: 'number' },
      settlementDate:                { type: 'string' },
      transactionId:                 { type: 'string' },
    },
    required: [
      'totalPayout', 'earnings', 'marketing', 'uberFees',
      'netOrderErrorAdjustments', 'netTaxes',
      'taxOnEarnings', 'taxOnNetOrderErrorAdjustments', 'marketplaceFacilitatorTax',
      'settlementDate', 'transactionId',
    ],
  },
};

const TOOL_DONE_SCRAPE: Anthropic.Tool = {
  name: 'done',
  description: 'Call AFTER report_payout to terminate.',
  input_schema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['scraped', 'failed'] },
      reason: { type: 'string' },
    },
    required: ['status'],
  },
};

const SYSTEM_PROMPT_SCRAPE_UEM = `You are a control agent for the Uber Eats Manager "Payouts" page.

OBJECTIVE: Read every value in the Pay breakdown panel for the active store and active pay period, then call report_payout with the parsed numbers and call done(status="scraped").

CRITICAL RULES:
1. The breakdown panel has these labelled rows: Earnings, Marketing, Uber Fees, Net Order Error Adjustments, Net Taxes (expandable: Tax on Earnings, Tax on Net Order Error Adjustments, Marketplace Facilitator Tax), Total payout.
   Note: UEM sometimes labels the headline row "Total payout" and sometimes "Total Net Pay" — same number.
2. If Net Taxes is collapsed, CLICK the caret arrow on the LEFT side (around x=1165) to expand. Required to read the three sub-rows.
3. Signs matter:
   - Marketing, Uber Fees, Net Order Error Adjustments, Marketplace Facilitator Tax, Tax on Net Order Error Adjustments → NEGATIVE.
   - Earnings, Tax on Earnings → POSITIVE.
   - Net Taxes is usually $0.00.
4. settlementDate: convert "Your next payout is May 18, 2026" near the top to ISO YYYY-MM-DD.
5. transactionId: a string like "A8F7NHKPOD8TQ5Y" rendered next to the Pay-breakdown heading.
6. If the right-side panel is hidden, click to expand it BEFORE calling report_payout.
7. Always include a one-sentence text observation BEFORE each tool call.
8. After report_payout, the next call must be done().`;

export async function runVisionScrapeUemPayout(
  opts: VisionScrapeUemPayoutOptions,
): Promise<VisionScrapeUemPayoutResult> {
  let captured: UberPayout | null = null;

  const out = await runVisionCaptureLoop({
    page: opts.page,
    context: { date: 'uem-scrape', location: opts.runId },
    sink: opts.sink,
    maxSteps: opts.maxSteps ?? DEFAULT_MAX_STEPS_SCRAPE,
    model: opts.model ?? DEFAULT_MODEL,
    anthropic: opts.anthropic ?? defaultAnthropic(),
    systemPrompt: SYSTEM_PROMPT_SCRAPE_UEM,
    actionTools: [CLICK_TOOL, WAIT_TOOL],
    captureTools: [{
      tool: TOOL_REPORT_PAYOUT,
      handle: (input) => {
        const required: (keyof UberPayout)[] = [
          'totalPayout', 'earnings', 'marketing', 'uberFees',
          'netOrderErrorAdjustments', 'netTaxes',
          'taxOnEarnings', 'taxOnNetOrderErrorAdjustments', 'marketplaceFacilitatorTax',
        ];
        for (const k of required) {
          if (typeof (input as any)[k] !== 'number' || !Number.isFinite((input as any)[k])) {
            throw new Error(`report_payout missing/invalid field: ${k}`);
          }
        }
        captured = {
          totalPayout:                   Number(input.totalPayout),
          earnings:                      Number(input.earnings),
          marketing:                     Number(input.marketing),
          uberFees:                      Number(input.uberFees),
          netOrderErrorAdjustments:      Number(input.netOrderErrorAdjustments),
          netTaxes:                      Number(input.netTaxes),
          taxOnEarnings:                 Number(input.taxOnEarnings),
          taxOnNetOrderErrorAdjustments: Number(input.taxOnNetOrderErrorAdjustments),
          marketplaceFacilitatorTax:     Number(input.marketplaceFacilitatorTax),
          settlementDate:                String(input.settlementDate ?? ''),
          transactionId:                 String(input.transactionId ?? ''),
          readAt:                        new Date().toISOString(),
        };
        return 'payout captured; call done(status="scraped") to finish';
      },
    }],
    doneTool: TOOL_DONE_SCRAPE,
    validDoneStatuses: new Set(['scraped', 'failed']),
    fallbackStatus: 'failed',
    screenshotTag: 'uem-scrape',
  });

  if (out.status === 'scraped' && captured) {
    return { status: 'scraped', payout: captured, steps: out.steps };
  }
  return { status: 'failed', reason: out.reason ?? 'unknown', steps: out.steps };
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. R365 Login (vision) — types username + password, clicks Sign In
// ═══════════════════════════════════════════════════════════════════════════

export interface VisionLoginOptions {
  page:       Page;
  /** R365 root URL — driver lands here via page.goto first. */
  loginUrl:   string;
  username:   string;
  password:   string;
  sink:       ScreenshotSink;
  runId:      string;
  maxSteps?:  number;
  anthropic?: Anthropic;
}

export type VisionLoginResult =
  | { status: 'logged_in'; steps: VisionStep[] }
  | { status: 'failed';    reason: string; steps: VisionStep[] };

const SYSTEM_PROMPT_LOGIN = `You are a control agent driving the Restaurant365 (R365) login page.

OBJECTIVE: Type the username into the Username/Email field, type the password into the Password field, click "Sign In" / "Log In" / "Submit", then wait until the home dashboard renders. Call done(status="logged_in") once you can see the R365 home page (top navigation chrome with menu items like Home, Operations, Banking, etc.).

CRITICAL RULES:
1. The login form has two text inputs and one submit button. The Username/Email input is the upper one. Click it FIRST, then call type(x, y, value=USERNAME).
2. Then click the Password input and call type(x, y, value=PASSWORD).
3. Click the "Sign In" / "Log In" / "Submit" button.
4. The OIDC roundtrip takes 2-6 seconds. After clicking submit, use wait_ms(2000) and re-screenshot. The home page may take TWO waits before fully rendering.
5. If you see a multi-tenant chooser ("Choose an organisation") click the FIRST tenant listed (caobakerycafe).
6. If you see a session-expiring banner or modal, dismiss it by clicking its close X or pressing key("Escape").
7. If after 5 steps the home page is not visible, call done(status="failed").
8. Always include a one-sentence text observation BEFORE each tool call.`;

const TOOL_DONE_LOGIN: Anthropic.Tool = {
  name: 'done',
  description: 'Call only after the R365 home page is visible (top nav chrome rendered).',
  input_schema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['logged_in', 'failed'] },
      reason: { type: 'string' },
    },
    required: ['status'],
  },
};

export async function runVisionLogin(opts: VisionLoginOptions): Promise<VisionLoginResult> {
  console.log(`[runVisionLogin] goto ${opts.loginUrl}…`);
  try {
    // 'commit' returns on response headers — R365's SPA bundle never fires
    // the 'load' event reliably from Cloud Run egress. Same pattern as the
    // production bakery scraper at src/r365/scraper.ts:159.
    await opts.page.goto(opts.loginUrl, { waitUntil: 'commit', timeout: 120_000 });
    console.log(`[runVisionLogin] goto landed; url=${opts.page.url().slice(0, 100)}`);
  } catch (err: any) {
    console.log(`[runVisionLogin] goto threw (continuing): ${err?.message ?? err}`);
    // After a goto failure the page may still be in a pending-navigation
    // state; page.screenshot then blocks waiting for that to settle and
    // times out. window.stop() halts in-flight fetches so the vision loop
    // can screenshot whatever DOM has rendered so far.
    await opts.page.evaluate(() => { try { window.stop(); } catch {} }).catch(() => {});
  }

  // Block until R365's OIDC redirect chain reaches the IdP form. R365 chains
  // caobakerycafe.r365.com → /#/user/login → identity.r365.com/Account/Login;
  // from Cloud Run egress the full chain can take 30-120s. Without this wait,
  // the vision loop screenshots blank intermediate pages and burns its step
  // budget. URL-equivalent of the bakery scraper's `waitForSelector('input
  // [type="password"]', 120s)` — we cannot use selectors per the vision-only
  // directive, but waiting for the URL to land on the canonical IdP host
  // is a navigation-state check, not a DOM read.
  try {
    await opts.page.waitForURL(
      (u) => {
        const s = u.toString();
        return /identity\.restaurant365\.com/.test(s) || /\/Account\/Login/.test(s);
      },
      { timeout: 120_000 },
    );
    console.log(`[runVisionLogin] IdP redirect landed; url=${opts.page.url().slice(0, 100)}`);
  } catch (err: any) {
    // Soft-fail: if the IdP redirect never lands, let vision try to figure
    // out whatever's on screen rather than blocking the whole flow. R365
    // may serve a different login surface than the canonical OIDC IdP.
    console.log(`[runVisionLogin] waitForURL(IdP) timed out (continuing — vision will adapt): ${err?.message ?? err}`);
  }

  const systemPrompt = SYSTEM_PROMPT_LOGIN
    .replace('USERNAME', JSON.stringify(opts.username))
    .replace('PASSWORD', JSON.stringify(opts.password));

  const out = await runVisionCaptureLoop({
    page: opts.page,
    context: { date: 'r365-login', location: opts.runId },
    sink: opts.sink,
    maxSteps: opts.maxSteps ?? DEFAULT_MAX_STEPS_LOGIN,
    model: DEFAULT_MODEL,
    anthropic: opts.anthropic ?? defaultAnthropic(),
    systemPrompt,
    actionTools: [CLICK_TOOL, TYPE_TOOL, KEY_TOOL, WAIT_TOOL],
    captureTools: [],
    doneTool: TOOL_DONE_LOGIN,
    validDoneStatuses: new Set(['logged_in', 'failed']),
    fallbackStatus: 'failed',
    screenshotTag: 'r365-login',
  });

  if (out.status === 'logged_in') return { status: 'logged_in', steps: out.steps };
  return { status: 'failed', reason: out.reason ?? 'unknown', steps: out.steps };
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. Open Bank Deposit form (vision) — Create → Banking → Deposit + BD number
// ═══════════════════════════════════════════════════════════════════════════

export interface VisionOpenBdOptions {
  page:        Page;
  sink:        ScreenshotSink;
  runId:       string;
  /** Optional homepage URL — agent navigates here first if not already loaded. */
  homeUrl?:    string;
  maxSteps?:   number;
  anthropic?:  Anthropic;
}

export type VisionOpenBdResult =
  | { status: 'opened'; bdNumber: string; steps: VisionStep[] }
  | { status: 'failed'; reason: string;   steps: VisionStep[] };

const SYSTEM_PROMPT_OPEN_BD = `You are a control agent verifying that a Restaurant365 (R365) Bank Deposit form is rendered.

CONTEXT — the driver navigated the browser directly to the deep-link URL
\`https://caobakerycafe.restaurant365.com/#/form/BankDepositForm/00000000-0000-0000-0000-000000000000\`
and waited 5s for the legacy hash router to render the BD form. The form
loads with auto-minted BD number and defaults populated. Verified working
locally via scripts/probe-bd-form.ts on 2026-05-18.

OBJECTIVE: confirm the BD form is fully rendered, read the auto-minted BD
number from the page header, call report_bd_number, then done(status="opened").

WHAT THE RENDERED FORM LOOKS LIKE (verified frame_011 + local probe):
  - Browser URL: /#/form/BankDepositForm/<uuid>
  - Header text CENTERED at the top: "Bank Deposit - BD######"
    (six-digit BD number, e.g. "Bank Deposit - BD072406")
  - "Unapproved" status label just below the header
  - Top-left action buttons: Save | Approve | Action
  - Form rows:
      Number (e.g. BD072406, read-only) · Date (today's date)
      Checking Account dropdown (may be pre-populated with user's default,
        e.g. "10002 - Bird Road Operating")
      Location dropdown (may be pre-populated with user's default,
        e.g. "1 - Bird Road")
      Check Memo (empty)
  - Tabs row: "Undeposited Payments" (active, blue underline) | "Adjustments"
  - Undeposited Payments grid with columns: Date, Amount, Transaction,
    Location, Payment Method, Received From, Exclude
    (grid may show 0-30+ rows depending on the user's default location).
  - Bottom totals: "Undeposited Payments Total 0.00" and "Deposit Total 0.00"
    (totals stay 0.00 until rows are ticked).

ACTIONS YOU CAN TAKE:
1. wait_ms(2000) if the page still looks blank or partially rendered.
   The driver waited 5s pre-handoff, but a cold session may need more.
2. If a modal blocks ("Session expiring", "Release notes"), close via X
   or key("Escape").
3. DO NOT click anywhere on the form chrome — your only job is to verify
   the rendered state and read the BD number. Field-filling is handled
   by downstream vision agents (set_field, tick_undeposited, etc.).

DONE CRITERIA:
- Header text matches /Bank Deposit\\s*-\\s*BD\\d{6,}/ → extract the
  BD number, call report_bd_number({bdNumber}), then done(status="opened").
- If after 6 wait_ms steps the BD header never appears OR the URL has
  drifted away from \`/#/form/BankDepositForm/\` → done(status="failed",
  reason="<what you saw, current URL if visible>").

Always include a one-sentence observation BEFORE each tool call.`;

const TOOL_REPORT_BD_NUMBER: Anthropic.Tool = {
  name: 'report_bd_number',
  description: 'Report the Bank Deposit number you can see on the open form (e.g. "BD072305"). Call this BEFORE done(status="opened").',
  input_schema: {
    type: 'object',
    properties: { bdNumber: { type: 'string' } },
    required: ['bdNumber'],
  },
};

const TOOL_DONE_OPEN_BD: Anthropic.Tool = {
  name: 'done',
  description: 'Finish only AFTER report_bd_number was called and the Bank Deposit form is visibly rendered.',
  input_schema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['opened', 'failed'] },
      reason: { type: 'string' },
    },
    required: ['status'],
  },
};

export async function runVisionOpenBd(opts: VisionOpenBdOptions): Promise<VisionOpenBdResult> {
  if (opts.homeUrl) {
    // R365 SPA never fires 'load' reliably from Cloud Run egress (same issue
    // the bakery scraper uses 'commit' for, src/r365/scraper.ts:159). With
    // 'load' the goto silently times out at 60s, leaving the page in a
    // half-navigated state and the first screenshot then hangs forever.
    // Mirror the bakery: 'commit' + 120s + networkidle settle.
    await opts.page.goto(opts.homeUrl, { waitUntil: 'commit', timeout: 120_000 }).catch(() => {});
    await opts.page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});
    await opts.page.waitForTimeout(2_000);
  }

  let capturedBd: string | null = null;

  const out = await runVisionCaptureLoop({
    page: opts.page,
    context: { date: 'bd-open', location: opts.runId },
    sink: opts.sink,
    maxSteps: opts.maxSteps ?? DEFAULT_MAX_STEPS_OPEN_BD,
    model: DEFAULT_MODEL,
    anthropic: opts.anthropic ?? defaultAnthropic(),
    systemPrompt: SYSTEM_PROMPT_OPEN_BD,
    actionTools: [CLICK_TOOL, WAIT_TOOL, KEY_TOOL],
    captureTools: [{
      tool: TOOL_REPORT_BD_NUMBER,
      handle: (input) => {
        const raw = String((input as any).bdNumber ?? '').trim();
        const m = /\bBD\d{4,}\b/.exec(raw);
        if (!m) throw new Error(`report_bd_number value "${raw}" does not match /BD\\d{4,}/`);
        capturedBd = m[0];
        return `bd number captured: ${capturedBd}. Call done(status="opened") now.`;
      },
    }],
    doneTool: TOOL_DONE_OPEN_BD,
    validDoneStatuses: new Set(['opened', 'failed']),
    fallbackStatus: 'failed',
    screenshotTag: 'open-bd',
  });

  if (out.status === 'opened' && capturedBd) {
    return { status: 'opened', bdNumber: capturedBd, steps: out.steps };
  }
  return { status: 'failed', reason: out.reason ?? (capturedBd ? 'done without bdNumber' : 'no bdNumber captured'), steps: out.steps };
}

// ═══════════════════════════════════════════════════════════════════════════
// 4. Bank-Deposit field setters (vision) — Checking Account / Location / Date
// ═══════════════════════════════════════════════════════════════════════════

export type BdFieldName = 'checking-account' | 'location' | 'date';

export interface VisionSetBdFieldOptions {
  page:       Page;
  field:      BdFieldName;
  value:      string;
  sink:       ScreenshotSink;
  runId:      string;
  maxSteps?:  number;
  anthropic?: Anthropic;
}

export type VisionSetBdFieldResult =
  | { status: 'set';    steps: VisionStep[] }
  | { status: 'failed'; reason: string; steps: VisionStep[] };

const FIELD_PROMPTS: Record<BdFieldName, string> = {
  'checking-account': `OBJECTIVE: Set the "Checking Account" Kendo dropdown of the R365 Bank Deposit form to VAL.

R365 Kendo dropdowns require clicking the DROPDOWN ARROW (▼ chevron at the
RIGHT edge of the field, ~20px wide button) to open. Clicking the text
area alone often does NOT open the dropdown.

RULES:
1. Find the field labelled "Checking Account *". Click the DOWN-ARROW chevron at the RIGHT edge of the field (NOT the text portion). The dropdown panel should appear below the field.
2. wait_ms(800) for the dropdown items to render.
3. Type the FIRST 3-5 characters of VAL via type(x, y, value=PREFIX) into the field to filter the list.
4. wait_ms(800) for the filtered list to settle.
5. CLICK the dropdown item that contains the full VAL string. The dropdown closes and the chip shows VAL.
6. Verify the bound chip displays VAL, then call done(status="set").
7. If after 9 steps the dropdown doesn't render or the value can't be bound, call done(status="failed", reason="<what you saw>").`,

  'location': `OBJECTIVE: Set the "Location" Kendo dropdown of the R365 Bank Deposit form to VAL.

R365 Kendo dropdowns require clicking the DROPDOWN ARROW (▼ chevron at the
RIGHT edge of the field, ~20px wide button) to open. Clicking the text
area alone often does NOT open the dropdown (cycle-19 evidence: clicking
the field text at x=1285 didn't open the dropdown; clicking the chevron
at x=1406 did open it).

RULES:
1. Find the field labelled "Location *" (top-right of the form). Click the DOWN-ARROW chevron at the RIGHT edge of the field (NOT the text portion). The dropdown panel appears below.
2. wait_ms(1500) for the dropdown items to fully render — the list may take longer than other Kendo dropdowns because R365 enumerates ALL locations the user can see.
3. Type the FIRST 2-3 digits of the location code (e.g. "01" for "01 - Hollywood") via type(x, y, value=PREFIX) — text typing filters the visible list.
4. wait_ms(800) for the filtered list.
5. CLICK the dropdown item that contains VAL exactly.
6. Verify the bound chip shows VAL, then call done(status="set").
7. If after 10 steps the binding hasn't happened, call done(status="failed", reason="<current field text + what you saw>").`,

  'date': `OBJECTIVE: Set the "Date" field of the R365 Bank Deposit form to VAL (ISO YYYY-MM-DD).

RULES:
1. Click the Date field. It is the second-from-top input on the left side.
2. The field expects MM/DD/YYYY. Convert VAL to that format.
3. type(x, y, value=MM/DD/YYYY) — the type tool triple-clicks to select existing text first.
4. Press key("Tab") to commit. Verify the field re-renders the same date before done(status="set").`,
};

const TOOL_DONE_SET: Anthropic.Tool = {
  name: 'done',
  description: 'Call ONCE the field is visibly bound to the target value, or when you cannot bind it.',
  input_schema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['set', 'failed'] },
      reason: { type: 'string' },
    },
    required: ['status'],
  },
};

export async function runVisionSetBdField(opts: VisionSetBdFieldOptions): Promise<VisionSetBdFieldResult> {
  const systemPrompt = FIELD_PROMPTS[opts.field].replace(/VAL/g, `"${opts.value}"`);
  const result = await runVisionLoop({
    page:      opts.page,
    context:   { date: 'bd-form', location: opts.field },
    sink:      opts.sink,
    dryRun:    false,
    maxSteps:  opts.maxSteps ?? DEFAULT_MAX_STEPS_FIELD,
    model:     DEFAULT_MODEL,
    anthropic: opts.anthropic ?? defaultAnthropic(),
    systemPrompt,
    tools:     [CLICK_TOOL, WAIT_TOOL, TYPE_TOOL, TOOL_DONE_SET],
    validDoneStatuses: new Set(['set', 'failed']),
    fallbackStatus:    'failed',
    screenshotTag:     `set-${opts.field}`,
  });
  if (result.status === 'set') return { status: 'set', steps: result.steps };
  return { status: 'failed', reason: result.reason ?? 'unknown', steps: result.steps };
}

// ═══════════════════════════════════════════════════════════════════════════
// 5. Scrape the Undeposited Payments grid (vision)
// ═══════════════════════════════════════════════════════════════════════════
//
// Reports each visible UberEats-tagged row's (date, amount). The row's
// r365TxnId is a synthetic composite "${date}_${amount.toFixed(2)}" since
// the DOM attribute (data-uid) is not visible to a vision agent. The
// composite is unique within a single location's UberEats undeposited
// set (Uber posts one row per settlement-date per location).
//
// The agent also takes care of applying the Payment Method = UberEats
// column filter if it isn't already active.

export interface VisionScrapeUndepositedOptions {
  page:       Page;
  sink:       ScreenshotSink;
  runId:      string;
  maxSteps?:  number;
  anthropic?: Anthropic;
}

export type VisionScrapeUndepositedResult =
  | { status: 'scraped'; rows: UndepositedRow[]; steps: VisionStep[] }
  | { status: 'failed';  reason: string;         steps: VisionStep[] };

const SYSTEM_PROMPT_SCRAPE_UNDEP = `You are a control agent for the R365 Bank Deposit form's "Undeposited Payments" grid.

OBJECTIVE: Apply the Payment Method = UberEats filter if not already applied, then enumerate every visible UberEats row by calling report_row(date, amount) for each, then call done(status="scraped").

CRITICAL RULES:
1. The Undeposited Payments grid is in the lower half of the form. Its header columns are: checkbox / Date / Amount / Payment Method / Reference.
2. If the grid does NOT already show only UberEats rows, apply the filter:
   a. Click the funnel/filter icon in the "Payment Method" column header.
   b. The filter popup typically lists many tender types (DoorDash, Cash, Deposit 1 Amount, UberEats, etc.) — often MORE than fit on screen. If UberEats is not visible in the popup, use scroll(x, y, pixels) WITHIN the popup (positive pixels = down, ~200-400 per call) to find it. The popup itself is scrollable; do not scroll the page background.
   c. In the popup, click the UberEats checkbox and uncheck any other tender.
   d. Click "Filter" / "Apply".
3. For each visible row, read its Date (rendered MM/DD/YYYY) and Amount (rendered as "$XX.XX" or "XX.XX" possibly with commas) and call report_row({date: "YYYY-MM-DD", amount: <number>}).
4. The grid may show 0 rows (empty state — "No records to display"). In that case, call done(status="scraped") with no report_row calls.
5. Do NOT click any checkboxes on grid ROWS — that mutates the form. Only read row contents. Filter-popup checkboxes ARE allowed.
6. If the form's grid is not visible or unreachable, call done(status="failed").
7. After all visible UberEats rows are reported, call done(status="scraped").
8. Always include a one-sentence observation BEFORE each tool call.
9. Available tools: click, type, wait_ms, key, scroll, report_row, done. Do NOT call any other tool name — unknown tool calls abort the run.`;

const TOOL_REPORT_ROW: Anthropic.Tool = {
  name: 'report_row',
  description: 'Report one Undeposited UberEats row. Date must be ISO YYYY-MM-DD; convert from MM/DD/YYYY before calling. Amount is a number in dollars.',
  input_schema: {
    type: 'object',
    properties: {
      date:   { type: 'string', description: 'ISO YYYY-MM-DD' },
      amount: { type: 'number' },
    },
    required: ['date', 'amount'],
  },
};

const TOOL_DONE_SCRAPE_UNDEP: Anthropic.Tool = {
  name: 'done',
  description: 'Call after every visible UberEats row has been reported.',
  input_schema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['scraped', 'failed'] },
      reason: { type: 'string' },
    },
    required: ['status'],
  },
};

/** Build the synthetic r365TxnId from (date, amount). Stable, vision-readable,
 *  unique within a single location's UberEats undeposited rows. */
export function syntheticTxnId(date: string, amount: number): string {
  return `${date}_${amount.toFixed(2)}`;
}

export async function runVisionScrapeUndeposited(opts: VisionScrapeUndepositedOptions): Promise<VisionScrapeUndepositedResult> {
  const rows: UndepositedRow[] = [];

  const out = await runVisionCaptureLoop({
    page: opts.page,
    context: { date: 'undep-scrape', location: opts.runId },
    sink: opts.sink,
    maxSteps: opts.maxSteps ?? DEFAULT_MAX_STEPS_UNDEP,
    model: DEFAULT_MODEL,
    anthropic: opts.anthropic ?? defaultAnthropic(),
    systemPrompt: SYSTEM_PROMPT_SCRAPE_UNDEP,
    actionTools: [CLICK_TOOL, TYPE_TOOL, WAIT_TOOL, KEY_TOOL, SCROLL_TOOL],
    captureTools: [{
      tool: TOOL_REPORT_ROW,
      handle: (input) => {
        const date = String((input as any).date ?? '').trim();
        const amount = Number((input as any).amount);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`report_row date must be ISO YYYY-MM-DD; got "${date}"`);
        if (!Number.isFinite(amount)) throw new Error(`report_row amount must be a number; got ${amount}`);
        rows.push({
          date,
          amount,
          r365TxnId: syntheticTxnId(date, amount),
          inPeriod: false,
        });
        return `row ${rows.length} captured: ${date} ${amount.toFixed(2)}`;
      },
    }],
    doneTool: TOOL_DONE_SCRAPE_UNDEP,
    validDoneStatuses: new Set(['scraped', 'failed']),
    fallbackStatus: 'failed',
    screenshotTag: 'undep-scrape',
  });

  if (out.status === 'scraped') return { status: 'scraped', rows, steps: out.steps };
  return { status: 'failed', reason: out.reason ?? 'unknown', steps: out.steps };
}

// ═══════════════════════════════════════════════════════════════════════════
// 5b. Discover dropdown options (vision)
// ═══════════════════════════════════════════════════════════════════════════
//
// One-shot tool for the operator-config flow: given an open R365 Bank Deposit
// form and a search fragment, opens either the Location or Checking Account
// Kendo dropdown, types the fragment as a filter, and reports every visible
// option string back via the report_option capture tool.
//
// Used by /admin/discover-r365-mappings to populate the 10 `?? -` placeholder
// `cao_store_mapping` rows with their real R365 numeric prefix + account name
// without the operator having to look them up manually in R365.

export type DiscoverField = 'location' | 'checking-account';

export interface VisionDiscoverDropdownOptions {
  page:       Page;
  field:      DiscoverField;
  /** Search fragment to type into the filter input — typically the first
   *  3-5 letters of the location name (e.g. "Bird" for Bird Road). */
  filter:     string;
  sink:       ScreenshotSink;
  runId:      string;
  maxSteps?:  number;
  anthropic?: Anthropic;
}

export type VisionDiscoverDropdownResult =
  | { status: 'discovered'; options: string[]; steps: VisionStep[] }
  | { status: 'failed';     reason: string;    steps: VisionStep[] };

const DISCOVER_FIELD_PROMPTS: Record<DiscoverField, string> = {
  'location': `OBJECTIVE: Open the "Location" Kendo dropdown of the R365 Bank Deposit form, filter it by FILTER, and report every visible option via report_option(value).

R365 Kendo dropdowns require clicking the DOWN-ARROW chevron at the RIGHT edge of the field (~20px wide button), NOT the text portion.

RULES:
1. Find the field labelled "Location *" in the form (top-right area). Click the chevron at the right edge to open the dropdown panel.
2. wait_ms(1500) for the panel to render.
3. type(x, y, value=FILTER) into the search input at the top of the panel — this filters the list. The variable FILTER is provided below.
4. wait_ms(800) for the filter to settle.
5. For EVERY visible option in the filtered list (typically formatted "NN - <Name>" or just "<Name>"), call report_option({value: "<exact text>"}). One call per option. Read the text exactly as rendered — preserve the numeric prefix, spaces, and any suffix.
6. If the panel shows "No items" or zero entries after filtering, call done(status="discovered") with no report_option calls.
7. After every visible option has been reported, call done(status="discovered").
8. If the dropdown won't open, the panel never renders, or the form is unreachable, call done(status="failed", reason="<what you saw>").

FILTER = "FILTER_VALUE"`,

  'checking-account': `OBJECTIVE: Open the "Checking Account" Kendo dropdown of the R365 Bank Deposit form, filter it by FILTER, and report every visible option via report_option(value).

R365 Kendo dropdowns require clicking the DOWN-ARROW chevron at the RIGHT edge of the field (~20px wide button), NOT the text portion.

RULES:
1. Find the field labelled "Checking Account *". Click the chevron at the right edge to open the dropdown panel.
2. wait_ms(1500) for the panel to render — the Checking Account list is long (every bank account across every location), so first paint may lag.
3. type(x, y, value=FILTER) into the search input at the top of the panel to filter. The variable FILTER is provided below.
4. wait_ms(800) for the filter to settle.
5. For EVERY visible option in the filtered list (typically formatted "NNNNN - <Name> -<lastFour>" — e.g. "14033 - Quail Roost -1813"), call report_option({value: "<exact text>"}). One call per option. Preserve the prefix digits, spaces, hyphens, and last-four suffix exactly as rendered.
6. If the panel shows "No items" or zero entries after filtering, call done(status="discovered") with no report_option calls.
7. After every visible option has been reported, call done(status="discovered").
8. If the dropdown won't open, the panel never renders, or the form is unreachable, call done(status="failed", reason="<what you saw>").

FILTER = "FILTER_VALUE"`,
};

const TOOL_REPORT_OPTION: Anthropic.Tool = {
  name: 'report_option',
  description: 'Report one option visible in the currently-open + filtered R365 Kendo dropdown panel. Call ONCE per visible item, with the value rendered exactly as shown on screen.',
  input_schema: {
    type: 'object',
    properties: {
      value: { type: 'string', description: 'The exact text of one visible dropdown option.' },
    },
    required: ['value'],
  },
};

const TOOL_DONE_DISCOVER: Anthropic.Tool = {
  name: 'done',
  description: 'Call after every visible filtered option has been reported via report_option, OR call with status="failed" if the dropdown could not be opened/filtered.',
  input_schema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['discovered', 'failed'] },
      reason: { type: 'string' },
    },
    required: ['status'],
  },
};

const DEFAULT_MAX_STEPS_DISCOVER = 18;

export async function runVisionDiscoverDropdown(opts: VisionDiscoverDropdownOptions): Promise<VisionDiscoverDropdownResult> {
  const options: string[] = [];
  const systemPrompt = DISCOVER_FIELD_PROMPTS[opts.field].replace(/FILTER_VALUE/g, opts.filter);

  const out = await runVisionCaptureLoop({
    page:      opts.page,
    context:   { date: 'discover', location: `${opts.field}-${opts.filter}` },
    sink:      opts.sink,
    maxSteps:  opts.maxSteps ?? DEFAULT_MAX_STEPS_DISCOVER,
    model:     DEFAULT_MODEL,
    anthropic: opts.anthropic ?? defaultAnthropic(),
    systemPrompt,
    actionTools: [CLICK_TOOL, TYPE_TOOL, WAIT_TOOL, KEY_TOOL],
    captureTools: [{
      tool: TOOL_REPORT_OPTION,
      handle: (input) => {
        const value = String((input as any).value ?? '').trim();
        if (!value) throw new Error('report_option.value must be a non-empty string');
        // Dedupe — Anthropic occasionally double-reports the same row when the
        // dropdown re-renders mid-loop.
        if (!options.includes(value)) options.push(value);
        return `option ${options.length} captured: ${value}`;
      },
    }],
    doneTool: TOOL_DONE_DISCOVER,
    validDoneStatuses: new Set(['discovered', 'failed']),
    fallbackStatus: 'failed',
    screenshotTag: `discover-${opts.field}`,
  });

  if (out.status === 'discovered') return { status: 'discovered', options, steps: out.steps };
  return { status: 'failed', reason: out.reason ?? 'unknown', steps: out.steps };
}

// ═══════════════════════════════════════════════════════════════════════════
// 6. Tick Undeposited rows (vision)
// ═══════════════════════════════════════════════════════════════════════════
//
// Takes a list of synthetic txn ids (date_amount) and asks the agent to
// click the checkbox of every row whose displayed date+amount matches.
// Verifies each click via screenshot before reporting done.

export interface VisionTickUndepositedOptions {
  page:       Page;
  /** Rows to tick — each must include date (ISO YYYY-MM-DD) + amount. */
  targets:    Array<{ date: string; amount: number }>;
  sink:       ScreenshotSink;
  runId:      string;
  maxSteps?:  number;
  anthropic?: Anthropic;
}

export type VisionTickUndepositedResult =
  | { status: 'ticked'; tickedRows: UndepositedRow[]; steps: VisionStep[] }
  | { status: 'failed'; reason: string;               steps: VisionStep[] };

const TOOL_REPORT_TICKED: Anthropic.Tool = {
  name: 'report_ticked',
  description: 'Report one row that has been ticked (its checkbox is now visibly checked). Call once per row AFTER you click its checkbox and verify the tick rendered.',
  input_schema: {
    type: 'object',
    properties: {
      date:   { type: 'string', description: 'ISO YYYY-MM-DD' },
      amount: { type: 'number' },
    },
    required: ['date', 'amount'],
  },
};

const TOOL_DONE_TICK: Anthropic.Tool = {
  name: 'done',
  description: 'Call when every target row has been ticked AND verified, OR when you cannot tick a target.',
  input_schema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['ticked', 'failed'] },
      reason: { type: 'string' },
    },
    required: ['status'],
  },
};

export async function runVisionTickUndepositedRows(opts: VisionTickUndepositedOptions): Promise<VisionTickUndepositedResult> {
  const targetsList = opts.targets.map(t => `  - ${t.date} $${t.amount.toFixed(2)}`).join('\n');
  const systemPrompt = `You are a control agent for the R365 Bank Deposit form's "Undeposited Payments" grid.

OBJECTIVE: Tick the checkbox of every UberEats row matching one of these targets:
${targetsList}

After ticking each one (and visually confirming the box is checked), call report_ticked({date, amount}) for it. After ALL targets are ticked, call done(status="ticked").

CRITICAL RULES:
1. The grid shows UberEats undeposited rows. Each row has a checkbox on the LEFT (column 1).
2. Match by Date (rendered MM/DD/YYYY — convert mentally to ISO for the report) AND Amount.
3. For each target, click the checkbox at its row's left edge. Use wait_ms(400) after the click, then re-screenshot to verify the box is checked (a checkmark/tick is visible).
4. Once visible: call report_ticked({date: "YYYY-MM-DD", amount: <number>}).
5. Skip rows whose date+amount do NOT match any target.
6. If a target row is not visible (e.g. needs scroll), scroll the grid by clicking the scrollbar at the right edge or by clicking inside the grid and pressing key("ArrowDown") a few times.
7. If a target is genuinely not in the grid after a reasonable search, call done(status="failed", reason="row X not found").
8. After all targets are ticked, call done(status="ticked").
9. Always include a one-sentence observation BEFORE each tool call.`;

  const ticked: UndepositedRow[] = [];
  const wantedSet = new Set(opts.targets.map(t => syntheticTxnId(t.date, t.amount)));

  const out = await runVisionCaptureLoop({
    page: opts.page,
    context: { date: 'undep-tick', location: opts.runId },
    sink: opts.sink,
    maxSteps: opts.maxSteps ?? DEFAULT_MAX_STEPS_TICK,
    model: DEFAULT_MODEL,
    anthropic: opts.anthropic ?? defaultAnthropic(),
    systemPrompt,
    actionTools: [CLICK_TOOL, WAIT_TOOL, KEY_TOOL],
    captureTools: [{
      tool: TOOL_REPORT_TICKED,
      handle: (input) => {
        const date = String((input as any).date ?? '').trim();
        const amount = Number((input as any).amount);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`report_ticked date must be ISO; got "${date}"`);
        if (!Number.isFinite(amount)) throw new Error(`report_ticked amount must be a number`);
        const id = syntheticTxnId(date, amount);
        if (!wantedSet.has(id)) {
          return `WARNING: reported row ${id} is not in the target set — ignored`;
        }
        ticked.push({ date, amount, r365TxnId: id, inPeriod: true });
        return `row ${id} marked ticked (${ticked.length}/${opts.targets.length})`;
      },
    }],
    doneTool: TOOL_DONE_TICK,
    validDoneStatuses: new Set(['ticked', 'failed']),
    fallbackStatus: 'failed',
    screenshotTag: 'undep-tick',
  });

  if (out.status === 'ticked') return { status: 'ticked', tickedRows: ticked, steps: out.steps };
  return { status: 'failed', reason: out.reason ?? 'unknown', steps: out.steps };
}

// ═══════════════════════════════════════════════════════════════════════════
// 7. Add Adjustment row (vision)
// ═══════════════════════════════════════════════════════════════════════════

export interface VisionAddAdjustmentOptions {
  page:       Page;
  row:        AdjustmentRow;
  sink:       ScreenshotSink;
  runId:      string;
  maxSteps?:  number;
  anthropic?: Anthropic;
}

export type VisionAddAdjustmentResult =
  | { status: 'added';  steps: VisionStep[] }
  | { status: 'failed'; reason: string; steps: VisionStep[] };

const TOOL_DONE_ADJ: Anthropic.Tool = {
  name: 'done',
  description: 'Call after the adjustment row appears in the Adjustments grid with the correct account + amount, OR when the row cannot be added.',
  input_schema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['added', 'failed'] },
      reason: { type: 'string' },
    },
    required: ['status'],
  },
};

export async function runVisionAddAdjustment(opts: VisionAddAdjustmentOptions): Promise<VisionAddAdjustmentResult> {
  const acctFull   = opts.row.glAccount;
  const acctPrefix = acctFull.slice(0, 5);
  const amount     = opts.row.amount.toFixed(2);

  const systemPrompt = `You are a control agent for the R365 Bank Deposit form's "Adjustments" tab.

OBJECTIVE: Switch to the Adjustments tab, add one adjustment row with GL account "${acctFull}" and amount ${amount}, then call done(status="added") once the row is visible in the grid.

CRITICAL RULES:
1. Click the "Adjustments" tab (a tab in the middle of the form, alongside "Undeposited Payments"). wait_ms(500).
2. Click the empty Account cell at the top of the Adjustments grid (or click the "Add Adjustment" / "+" button if visible).
3. In the Account autocomplete, type(x, y, value="${acctPrefix}") — first 5 chars only, triggers the autocomplete.
4. wait_ms(800), then CLICK the dropdown item whose text contains "${acctFull.slice(0, 24)}".
5. Click the Amount cell (right of the Account cell), then type(x, y, value="${amount}").
6. Press key("Tab") to commit the amount.
7. If there is a separate "Add" button on the toolbar, click it.
8. Verify the new row appears in the Adjustments grid below — account text visible + amount visible.
9. Call done(status="added") only after visual confirmation. If anything fails, done(status="failed").
10. Always include a one-sentence observation BEFORE each tool call.`;

  const result = await runVisionLoop({
    page:      opts.page,
    context:   { date: 'bd-adj', location: opts.runId },
    sink:      opts.sink,
    dryRun:    false,
    maxSteps:  opts.maxSteps ?? DEFAULT_MAX_STEPS_ADJ,
    model:     DEFAULT_MODEL,
    anthropic: opts.anthropic ?? defaultAnthropic(),
    systemPrompt,
    tools:     [CLICK_TOOL, WAIT_TOOL, TYPE_TOOL, TOOL_DONE_ADJ],
    validDoneStatuses: new Set(['added', 'failed']),
    fallbackStatus:    'failed',
    screenshotTag:     'bd-adj',
  });
  if (result.status === 'added') return { status: 'added', steps: result.steps };
  return { status: 'failed', reason: result.reason ?? 'unknown', steps: result.steps };
}

// ═══════════════════════════════════════════════════════════════════════════
// 8. Read Deposit Total (vision)
// ═══════════════════════════════════════════════════════════════════════════

export interface VisionReadDepositTotalOptions {
  page:       Page;
  sink:       ScreenshotSink;
  runId:      string;
  maxSteps?:  number;
  anthropic?: Anthropic;
}

export type VisionReadDepositTotalResult =
  | { status: 'read';   total: number;  steps: VisionStep[] }
  | { status: 'failed'; reason: string; steps: VisionStep[] };

const TOOL_REPORT_TOTAL: Anthropic.Tool = {
  name: 'report_total',
  description: 'Report the numeric Deposit Total visible on the form. Strip currency symbols and commas before reporting.',
  input_schema: {
    type: 'object',
    properties: { total: { type: 'number' } },
    required: ['total'],
  },
};

const TOOL_DONE_TOTAL: Anthropic.Tool = {
  name: 'done',
  description: 'Call after report_total to terminate.',
  input_schema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['read', 'failed'] },
      reason: { type: 'string' },
    },
    required: ['status'],
  },
};

const SYSTEM_PROMPT_READ_TOTAL = `You are a control agent for the R365 Bank Deposit form.

OBJECTIVE: Read the "Deposit Total" number from the form (typically bottom-right or in the form header) and call report_total({total: <number>}) then done(status="read").

CRITICAL RULES:
1. Find the label "Deposit Total" anywhere on the form. The number is in the adjacent cell to its right (or below).
2. Strip the currency sign ($) and any commas. Send the raw numeric value: e.g. "$2,034.55" → 2034.55.
3. Negative numbers may appear as "($X.XX)" or "-$X.XX" — convert to a negative JS number.
4. If you cannot find Deposit Total in the visible viewport, call done(status="failed", reason="not visible").
5. Always include a one-sentence observation BEFORE each tool call.`;

export async function runVisionReadDepositTotal(opts: VisionReadDepositTotalOptions): Promise<VisionReadDepositTotalResult> {
  let captured: number | null = null;

  const out = await runVisionCaptureLoop({
    page: opts.page,
    context: { date: 'bd-total', location: opts.runId },
    sink: opts.sink,
    maxSteps: opts.maxSteps ?? DEFAULT_MAX_STEPS_TOTAL,
    model: DEFAULT_MODEL,
    anthropic: opts.anthropic ?? defaultAnthropic(),
    systemPrompt: SYSTEM_PROMPT_READ_TOTAL,
    actionTools: [],
    captureTools: [{
      tool: TOOL_REPORT_TOTAL,
      handle: (input) => {
        const n = Number((input as any).total);
        if (!Number.isFinite(n)) throw new Error(`report_total must be a finite number; got ${(input as any).total}`);
        captured = n;
        return `total captured: ${n.toFixed(2)}. Call done(status="read") to finish.`;
      },
    }],
    doneTool: TOOL_DONE_TOTAL,
    validDoneStatuses: new Set(['read', 'failed']),
    fallbackStatus: 'failed',
    screenshotTag: 'bd-total',
  });

  if (out.status === 'read' && captured !== null) {
    return { status: 'read', total: captured, steps: out.steps };
  }
  return { status: 'failed', reason: out.reason ?? 'no total captured', steps: out.steps };
}

// ═══════════════════════════════════════════════════════════════════════════
// 9. Approve Bank Deposit (vision)
// ═══════════════════════════════════════════════════════════════════════════

export interface VisionApproveBdOptions {
  page:       Page;
  sink:       ScreenshotSink;
  runId:      string;
  maxSteps?:  number;
  anthropic?: Anthropic;
}

export type VisionApproveBdResult =
  | { status: 'approved'; steps: VisionStep[] }
  | { status: 'failed';   reason: string; steps: VisionStep[] };

const SYSTEM_PROMPT_APPROVE_BD = `You are a control agent for the R365 Bank Deposit form Approve dropdown.

OBJECTIVE: Open the Approve dropdown in the form header, click the FIRST item labelled "Approve", wait for the "Approving..." spinner to clear, then visually verify the green "Approved Successfully" toast / banner before calling done(status="approved").

CRITICAL RULES:
1. The Approve control is a DROPDOWN with THREE menu items: "Approve" / "Approve and New" / "Approve and Close". Click the FIRST item — plain "Approve". Do NOT click "Approve and Close" — that variant closes the form and prevents the downstream verify_post_approve gate from re-reading the Deposit Total.
2. First click OPENS the dropdown; SECOND click on the "Approve" item is what fires the action.
3. After the approve click, an "Approving..." spinner appears for ~1-2 seconds. Wait for it to clear before judging outcome.
4. Watch for the green "Approved Successfully" banner OR a red error toast. Only call done(status="approved") after seeing the green banner.
5. If a red error toast appears, call done(status="failed", reason="<exact toast text>").
6. If you cannot find the Approve dropdown, call done(status="failed").
7. Always include a one-sentence observation before each tool call.`;

const TOOL_DONE_APPROVE_BD: Anthropic.Tool = {
  name: 'done',
  description: 'Finish only after visual confirmation of either the Approved Successfully banner or an error toast.',
  input_schema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['approved', 'failed'] },
      reason: { type: 'string' },
    },
    required: ['status'],
  },
};

export async function runVisionApproveBd(opts: VisionApproveBdOptions): Promise<VisionApproveBdResult> {
  const result = await runVisionLoop({
    page:      opts.page,
    context:   { date: 'bd-approve', location: opts.runId },
    sink:      opts.sink,
    dryRun:    false,
    maxSteps:  opts.maxSteps ?? DEFAULT_MAX_STEPS_APPROVE,
    model:     DEFAULT_MODEL,
    anthropic: opts.anthropic ?? defaultAnthropic(),
    systemPrompt: SYSTEM_PROMPT_APPROVE_BD,
    tools:     [CLICK_TOOL, WAIT_TOOL, TOOL_DONE_APPROVE_BD],
    validDoneStatuses: new Set(['approved', 'failed']),
    fallbackStatus:    'failed',
    screenshotTag:     'approve-bd',
  });
  if (result.status === 'approved') return { status: 'approved', steps: result.steps };
  return { status: 'failed', reason: result.reason ?? 'unknown', steps: result.steps };
}

// ═══════════════════════════════════════════════════════════════════════════
// 10. Unapprove Bank Deposit (vision)
// ═══════════════════════════════════════════════════════════════════════════

export interface VisionUnapproveOptions {
  page:       Page;
  bdNumber:   string;
  sink:       ScreenshotSink;
  runId:      string;
  maxSteps?:  number;
  anthropic?: Anthropic;
}

export type VisionUnapproveResult =
  | { status: 'unapproved';     steps: VisionStep[] }
  | { status: 'not_approved';   steps: VisionStep[] }   // BD was already Unapproved — no-op
  | { status: 'failed';         reason: string; steps: VisionStep[] };

const TOOL_DONE_UNAPP: Anthropic.Tool = {
  name: 'done',
  description: 'Call after the form header shows "Unapproved" (or you confirm it was never Approved).',
  input_schema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['unapproved', 'not_approved', 'failed'] },
      reason: { type: 'string' },
    },
    required: ['status'],
  },
};

export async function runVisionUnapprove(opts: VisionUnapproveOptions): Promise<VisionUnapproveResult> {
  const systemPrompt = `You are a control agent for the R365 Bank Deposit form (currently showing BD ${opts.bdNumber}).

OBJECTIVE: If the BD is currently Approved, click the Approve dropdown (now reading "Approved"), click the "Unapprove" menu item, and wait for the form header to switch to "Unapproved". Call done(status="unapproved"). If the BD is already Unapproved, call done(status="not_approved") — this is a no-op and considered success by the caller.

CRITICAL RULES:
1. Look at the form header / status pill — if it reads "Unapproved", call done(status="not_approved") immediately.
2. If it reads "Approved", click the Approve dropdown caret (the small arrow next to "Approved"). A menu drops down.
3. Click "Unapprove" in the menu.
4. wait_ms(1500) for the form to re-render.
5. Verify the header now reads "Unapproved" — then done(status="unapproved").
6. If a confirmation modal appears ("Are you sure?"), click "Yes" / "Confirm" / "OK".
7. If after 5 attempts you cannot reach the Unapprove action, done(status="failed").
8. Always include a one-sentence observation BEFORE each tool call.`;

  const result = await runVisionLoop({
    page:      opts.page,
    context:   { date: 'bd-unapprove', location: opts.runId },
    sink:      opts.sink,
    dryRun:    false,
    maxSteps:  opts.maxSteps ?? DEFAULT_MAX_STEPS_UNAPP,
    model:     DEFAULT_MODEL,
    anthropic: opts.anthropic ?? defaultAnthropic(),
    systemPrompt,
    tools:     [CLICK_TOOL, WAIT_TOOL, TOOL_DONE_UNAPP],
    validDoneStatuses: new Set(['unapproved', 'not_approved', 'failed']),
    fallbackStatus:    'failed',
    screenshotTag:     'bd-unapprove',
  });
  if (result.status === 'unapproved')   return { status: 'unapproved',   steps: result.steps };
  if (result.status === 'not_approved') return { status: 'not_approved', steps: result.steps };
  return { status: 'failed', reason: result.reason ?? 'unknown', steps: result.steps };
}

// ═══════════════════════════════════════════════════════════════════════════
// 11. Scrape Bank Deposits list (vision)
// ═══════════════════════════════════════════════════════════════════════════
//
// Used by the out-of-band scan LangGraph (uber-r365-bd-scan-graph) to
// populate the existing-BD cache that closes the R-UBER-7 invariant gap —
// detects BDs Carlos posted manually outside this automation. The agent
// navigates from the home page to the Bank Deposits list (no deep-link),
// applies the date filter, reports each visible row via report_bd_row,
// paginates if needed, then done(status="scraped").

export interface VisionScrapeBdListOptions {
  page:       Page;
  /** Optional home URL — agent navigates here before traversing to the list. */
  homeUrl?:   string;
  /** ISO YYYY-MM-DD lower bound for the BD list "from" date filter. */
  sinceISO:   string;
  sink:       ScreenshotSink;
  runId:      string;
  maxSteps?:  number;
  anthropic?: Anthropic;
}

export interface ScrapedBdRow {
  bdNumber:        string;
  locationCode:    string;
  settlementDate:  string;
  depositTotal:    number;
  checkingAccount: string;
  status:          'Approved' | 'Unapproved';
}

export type VisionScrapeBdListResult =
  | { status: 'scraped'; rows: ScrapedBdRow[]; steps: VisionStep[] }
  | { status: 'failed';  reason: string;       steps: VisionStep[] };

const TOOL_REPORT_BD_ROW: Anthropic.Tool = {
  name: 'report_bd_row',
  description: 'Report one row from the Bank Deposits list. Call once per row.',
  input_schema: {
    type: 'object',
    properties: {
      bdNumber:        { type: 'string', description: 'e.g. "BD072305"' },
      locationCode:    { type: 'string', description: 'e.g. "21 - Quail Roost"' },
      settlementDate:  { type: 'string', description: 'ISO YYYY-MM-DD; convert from MM/DD/YYYY' },
      depositTotal:    { type: 'number' },
      checkingAccount: { type: 'string' },
      status:          { type: 'string', enum: ['Approved', 'Unapproved'] },
    },
    required: ['bdNumber', 'locationCode', 'settlementDate', 'depositTotal', 'checkingAccount', 'status'],
  },
};

const TOOL_DONE_BD_LIST: Anthropic.Tool = {
  name: 'done',
  description: 'Call when every visible BD row has been reported AND no more pages remain (or you cannot proceed).',
  input_schema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['scraped', 'failed'] },
      reason: { type: 'string' },
    },
    required: ['status'],
  },
};

export async function runVisionScrapeBdList(opts: VisionScrapeBdListOptions): Promise<VisionScrapeBdListResult> {
  if (opts.homeUrl) {
    // Same R365 SPA load-event problem as runVisionOpenBd. See comment there
    // (~line 632) — 'load' doesn't fire reliably, screenshots then hang.
    // Mirror the bakery: 'commit' + 120s + networkidle settle + 2s grace.
    await opts.page.goto(opts.homeUrl, { waitUntil: 'commit', timeout: 120_000 }).catch(() => {});
    await opts.page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});
    await opts.page.waitForTimeout(2_000);
  }

  const rows: ScrapedBdRow[] = [];
  const seen = new Set<string>();

  // Convert sinceISO → MM/DD/YYYY for the agent to type into the filter.
  const [yyyy, mm, dd] = opts.sinceISO.split('-');
  const fromUS = `${mm}/${dd}/${yyyy}`;

  const systemPrompt = `You are a control agent driving Restaurant365 (R365) to enumerate the Bank Deposits list.

OBJECTIVE: From the R365 home page, navigate to the Bank Deposits list (menu trail: top-nav "Banking" / "Accounting" → "Bank Deposit List" / "Bank Deposits"). Set the date filter "From" / "Start" to ${fromUS}. For every BD row visible in the grid, call report_bd_row(bdNumber, locationCode, settlementDate, depositTotal, checkingAccount, status). Paginate (click the next-page arrow at the bottom of the grid) until no more rows remain. Then call done(status="scraped").

CRITICAL RULES:
1. To reach the list: click the top-nav menu item that opens to "Bank Deposits" — likely under "Banking" or "Accounting". The list page has a column header reading "Number" or "BD Number" and lists rows like "BD072305".
2. Once the grid renders, locate the date-range "From" / "Start Date" input. Click it, type "${fromUS}" via type(x, y, value="${fromUS}"), press key("Tab"). The grid auto-refreshes.
3. For each visible row, extract: BD Number, Date (MM/DD/YYYY → convert to ISO YYYY-MM-DD), Checking Account, Location, Deposit Total ($X,XXX.XX → number), Status ("Approved" or "Unapproved"). Call report_bd_row.
4. If you see a duplicate row you've already reported (same bdNumber), skip it.
5. When you've reported every visible row on the page, check the bottom of the grid for pagination. If a "Next" arrow is visible AND enabled, click it. wait_ms(1500). Report the new page's rows.
6. When there are no more rows OR no "Next" arrow, call done(status="scraped").
7. If you cannot reach the list or the grid is empty, call done(status="scraped") (empty result is valid) — only use status="failed" for genuine errors (navigation broken, can't see grid).
8. Always include a one-sentence observation BEFORE each tool call.`;

  const out = await runVisionCaptureLoop({
    page: opts.page,
    context: { date: 'bd-list', location: opts.runId },
    sink: opts.sink,
    maxSteps: opts.maxSteps ?? DEFAULT_MAX_STEPS_BD_LIST,
    model: DEFAULT_MODEL,
    anthropic: opts.anthropic ?? defaultAnthropic(),
    systemPrompt,
    actionTools: [CLICK_TOOL, WAIT_TOOL, TYPE_TOOL, KEY_TOOL],
    captureTools: [{
      tool: TOOL_REPORT_BD_ROW,
      handle: (input) => {
        const bd = String((input as any).bdNumber ?? '').trim();
        const loc = String((input as any).locationCode ?? '').trim();
        const date = String((input as any).settlementDate ?? '').trim();
        const total = Number((input as any).depositTotal);
        const acct = String((input as any).checkingAccount ?? '').trim();
        const status = String((input as any).status ?? '').trim();

        if (!/^BD\d{4,}$/.test(bd)) throw new Error(`bdNumber malformed: "${bd}"`);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`settlementDate must be ISO: "${date}"`);
        if (!Number.isFinite(total)) throw new Error(`depositTotal must be number`);
        if (status !== 'Approved' && status !== 'Unapproved') throw new Error(`status must be Approved|Unapproved: "${status}"`);

        if (seen.has(bd)) return `WARNING: bdNumber ${bd} already reported — skipped`;
        seen.add(bd);
        rows.push({
          bdNumber:        bd,
          locationCode:    loc,
          settlementDate:  date,
          depositTotal:    total,
          checkingAccount: acct,
          status:          status as 'Approved' | 'Unapproved',
        });
        return `row ${rows.length}: ${bd} ${loc} ${date} ${total.toFixed(2)} ${status}`;
      },
    }],
    doneTool: TOOL_DONE_BD_LIST,
    validDoneStatuses: new Set(['scraped', 'failed']),
    fallbackStatus: 'failed',
    screenshotTag: 'bd-list',
  });

  if (out.status === 'scraped') return { status: 'scraped', rows, steps: out.steps };
  return { status: 'failed', reason: out.reason ?? 'unknown', steps: out.steps };
}
