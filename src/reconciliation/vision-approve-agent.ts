// Vision-driven approval agent.
//
// Pure module. Receives a Playwright Page already navigated to the R365 DSS
// form iframe and a goal. Loops: screenshot → Claude vision call → tool
// dispatch → repeat. Returns a structured result + a complete trail of
// every action taken (for audit + the preview UI).
//
// Strict invariants:
//   • Tools are exactly { click, wait_ms, done }. No type_text, no
//     navigation. The agent's blast radius is intentionally narrow.
//   • In dryRun mode, click() is a no-op. wait_ms still runs (cheap, real
//     UI state would have advanced anyway). done() returns normally.
//   • The agent's `done(status='approved')` is NOT ground truth — it's a
//     claim. Independent grid verification happens upstream in
//     approveViaVision(). This module never reads R365 state.

import type { Page } from 'playwright';
import Anthropic from '@anthropic-ai/sdk';

// ─── Public types ───────────────────────────────────────────────────────────

export type VisionApproveStatus = 'approved' | 'already_approved' | 'failed';
export type VisionTypeStatus    = 'typed' | 'already_correct' | 'failed';

export interface VisionApproveResult {
  status:           VisionApproveStatus;
  reason?:          string;
  steps:            VisionStep[];
  inputTokens:      number;
  outputTokens:     number;
  cacheReadTokens:  number;
  durationMs:       number;
}

export interface VisionStep {
  index:           number;
  tool:            'click' | 'wait_ms' | 'type' | 'done';
  params:          Record<string, unknown>;
  reasoning:       string;
  screenshotUri:   string;
  executedAt:      string;
}

export interface VisionTypeResult {
  status:           VisionTypeStatus;
  reason?:          string;
  steps:            VisionStep[];
  inputTokens:      number;
  outputTokens:     number;
  cacheReadTokens:  number;
  durationMs:       number;
}

export interface ScreenshotSink {
  /** Persist a screenshot. Returns a URI/path that uniquely identifies it. */
  save(filename: string, image: Buffer): Promise<string>;
}

export interface VisionApproveOptions {
  page:        Page;
  context:     { date: string; location: string };
  sink:        ScreenshotSink;
  dryRun:      boolean;
  maxSteps?:   number;
  model?:      string;
  /** Inject an Anthropic client for tests. Defaults to a singleton. */
  anthropic?:  Anthropic;
}

// ─── Configuration ──────────────────────────────────────────────────────────

const DEFAULT_MODEL = 'claude-sonnet-4-6';
const DEFAULT_MAX_STEPS = 8;
const MAX_WAIT_MS = 2000;
const POST_CLICK_SETTLE_MS = 600;

// Hardened system prompt. Encodes the lessons from attempt #1 (calling
// done() after the dropdown trigger click instead of after the menu item).
const SYSTEM_PROMPT_APPROVE = `You are a control agent for the R365 Daily Sales Summary "Approve" UI.

OBJECTIVE: Click the Approve menu, then click the "Approve" menu item, then visually confirm the page status changed to "Approved" before calling done().

CRITICAL RULES — read every one before acting:

1. The Approve button is a DROPDOWN. The first click OPENS the dropdown and reveals the menu items. The SECOND click on the "Approve" menu item is what actually approves. Do NOT call done() after the first click — that is the dropdown trigger, not the action.

2. Before calling done(status="approved"), you must visually confirm the page now shows the row as "Approved". This usually appears as a green badge, a status text change, or the Approve button disappearing. If you have not seen this confirmation, take another screenshot and wait — do not assume.

3. If the page already shows "Approved" or you cannot find an Approve menu in the UI, call done(status="already_approved").

4. If you cannot find the Approve menu after 2 screenshots, or the UI shows an error/broken state, call done(status="failed", reason="<one sentence describing what you see>").

5. You have a hard step cap. After your second-to-last step, prefer calling done() with your best assessment over taking more screenshots.

6. Tool reference:
   - click(x, y): clicks at viewport coordinates. Coordinates are 0-based from the top-left.
   - wait_ms(ms): pauses for UI updates. Maximum 2000ms per call.
   - done({status, reason?}): finishes. status is "approved" | "already_approved" | "failed".

7. Always include a one-sentence text observation BEFORE your tool call describing what you see in the screenshot. This becomes part of the audit log.`;

// Shared building blocks for the per-task tool sets below. The Approve agent
// gets {click, wait_ms, done(approve)}; the Type-Deposit agent gets
// {click, wait_ms, type, done(type)}. Each agent's `done` enum is task-
// specific so the audit log can't mix the two outcomes up.

const TOOL_CLICK: Anthropic.Tool = {
  name: 'click',
  description: 'Click at viewport coordinates (0-indexed from top-left).',
  input_schema: {
    type: 'object',
    properties: {
      x: { type: 'number', description: 'horizontal pixel from left' },
      y: { type: 'number', description: 'vertical pixel from top' },
    },
    required: ['x', 'y'],
  },
};

const TOOL_WAIT_MS: Anthropic.Tool = {
  name: 'wait_ms',
  description: 'Pause for UI updates. Values above 2000 are clamped.',
  input_schema: {
    type: 'object',
    properties: {
      ms: { type: 'number', description: 'milliseconds to wait, clamped to [0, 2000]' },
    },
    required: ['ms'],
  },
};

// Replaces the contents of an input field at (x, y) with `value`. Triple-
// clicks to select all (the cross-browser way to select an input's existing
// content) and types the new value, dispatching real keyboard events so
// Kendo / Angular dirty-checks fire and downstream model mutations
// (including the journal Deposit 1 line item) are triggered as if a human
// typed. This is the lever the 04-24 plan used and that the 05-08 backend-
// PUT regression silently bypassed.
const TOOL_TYPE: Anthropic.Tool = {
  name: 'type',
  description: 'Replace the contents of an input field at (x, y) with `value`. The field is triple-clicked to select all existing text, then the new value is typed (real keyboard events). Use this for the Deposit #1 Total field.',
  input_schema: {
    type: 'object',
    properties: {
      x:     { type: 'number', description: 'horizontal pixel of the input field' },
      y:     { type: 'number', description: 'vertical pixel of the input field' },
      value: { type: 'string', description: 'text to type; must be ≤ 32 characters' },
    },
    required: ['x', 'y', 'value'],
  },
};

const TOOL_DONE_APPROVE: Anthropic.Tool = {
  name: 'done',
  description: 'Finish with a structured outcome. Only call after you have visually verified the page state.',
  input_schema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['approved', 'already_approved', 'failed'] },
      reason: { type: 'string', description: 'one-sentence explanation; required when status="failed"' },
    },
    required: ['status'],
  },
};

const TOOL_DONE_TYPE: Anthropic.Tool = {
  name: 'done',
  description: 'Finish with a structured outcome. Only call after you have visually verified that the Deposit #1 Total field shows the requested value.',
  input_schema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['typed', 'already_correct', 'failed'] },
      reason: { type: 'string', description: 'one-sentence explanation; required when status="failed"' },
    },
    required: ['status'],
  },
};

const APPROVE_TOOLS: Anthropic.Tool[] = [TOOL_CLICK, TOOL_WAIT_MS, TOOL_DONE_APPROVE];
const TYPE_TOOLS:    Anthropic.Tool[] = [TOOL_CLICK, TOOL_WAIT_MS, TOOL_TYPE, TOOL_DONE_TYPE];

// ─── Singleton client (lazy) ────────────────────────────────────────────────

let _anthropic: Anthropic | null = null;
function defaultAnthropic(): Anthropic {
  if (!_anthropic) {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new Error('ANTHROPIC_API_KEY is required for vision-approve-agent');
    }
    _anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return _anthropic;
}

// ─── Main entry ─────────────────────────────────────────────────────────────

export async function runVisionApprove(opts: VisionApproveOptions): Promise<VisionApproveResult> {
  const valid = new Set<string>(['approved', 'already_approved', 'failed']);
  const out = await runVisionLoop({
    page:         opts.page,
    context:      opts.context,
    sink:         opts.sink,
    dryRun:       opts.dryRun,
    maxSteps:     opts.maxSteps ?? DEFAULT_MAX_STEPS,
    model:        opts.model    ?? DEFAULT_MODEL,
    anthropic:    opts.anthropic ?? defaultAnthropic(),
    systemPrompt: SYSTEM_PROMPT_APPROVE,
    tools:        APPROVE_TOOLS,
    validDoneStatuses: valid,
    fallbackStatus:    'failed',
    screenshotTag:     'approve',
  });
  return {
    status:          out.status as VisionApproveStatus,
    reason:          out.reason,
    steps:           out.steps,
    inputTokens:     out.inputTokens,
    outputTokens:    out.outputTokens,
    cacheReadTokens: out.cacheReadTokens,
    durationMs:      out.durationMs,
  };
}

// ─── New: vision-driven Deposit #1 typing ──────────────────────────────────
//
// Restores the 2026-04-24 plan (e3f5568) that the 2026-05-08 backend-PUT
// fix (0ae680c) silently replaced. The agent visually finds the Deposit
// tab, clicks into the Deposit #1 Total field, types the verified value,
// and confirms the field shows the new amount. Real keyboard events fire
// Kendo / Angular dirty-checks, which is what creates the journal
// Deposit 1 line item — the missing step that produced the phantom
// shortage on Bird Road 2026-05-07.

export interface VisionTypeDepositOptions extends VisionApproveOptions {
  /** Amount to type into Deposit #1 Total. Formatted as `$X.XX` for the prompt. */
  expectedDeposit: number;
}

export async function runVisionTypeDeposit(opts: VisionTypeDepositOptions): Promise<VisionTypeResult> {
  const expected = opts.expectedDeposit;
  const valueStr = expected.toFixed(2);
  const systemPrompt = `You are a control agent for the R365 Daily Sales Summary form. Your goal is to TYPE the verified deposit value into the Deposit #1 Total field — nothing else. The Approve action is performed by a separate agent in a later step.

OBJECTIVE: Click the "Deposit" tab if it isn't already active, locate the "Deposit #1 Total" input, and type "${valueStr}" into it (replacing whatever is currently there). Then visually confirm the input shows ${valueStr} before calling done(status="typed").

CRITICAL RULES:

1. Always click the "Deposit" tab FIRST if you don't see the Deposit #1 Total field. The form opens on a different tab by default.

2. To replace the value: call type({x, y, value="${valueStr}"}) where (x, y) is the centre of the Deposit #1 Total input field. The tool triple-clicks to select all existing content, then types the new value — like a human pressing Cmd+A then typing.

3. Before calling done(status="typed"), visually confirm the field now shows "${valueStr}" (or "$${valueStr}", with or without dollar sign — Kendo formatting varies).

4. If the field already shows ${valueStr} (within $0.01) before you do anything, call done(status="already_correct") — no need to retype.

5. If the field is read-only, missing, the tab can't be reached, or the form shows an error/broken state, call done(status="failed", reason="<one sentence>"). Do NOT click Approve. Do NOT type into a different field.

6. You have a hard step cap. After your second-to-last step, prefer calling done() over more screenshots.

7. Tool reference:
   - click(x, y): clicks at viewport coordinates.
   - type(x, y, value): replaces the input at (x, y) with the given value. Max length is 32 chars.
   - wait_ms(ms): pauses for UI updates. Maximum 2000ms.
   - done({status, reason?}): finishes. status is "typed" | "already_correct" | "failed".

8. Always include a one-sentence text observation BEFORE your tool call describing what you see. This becomes part of the audit log.`;

  const valid = new Set<string>(['typed', 'already_correct', 'failed']);
  const out = await runVisionLoop({
    page:         opts.page,
    context:      opts.context,
    sink:         opts.sink,
    dryRun:       opts.dryRun,
    maxSteps:     opts.maxSteps ?? DEFAULT_MAX_STEPS,
    model:        opts.model    ?? DEFAULT_MODEL,
    anthropic:    opts.anthropic ?? defaultAnthropic(),
    systemPrompt,
    tools:        TYPE_TOOLS,
    validDoneStatuses: valid,
    fallbackStatus:    'failed',
    screenshotTag:     'type-deposit',
  });
  return {
    status:          out.status as VisionTypeStatus,
    reason:          out.reason,
    steps:           out.steps,
    inputTokens:     out.inputTokens,
    outputTokens:    out.outputTokens,
    cacheReadTokens: out.cacheReadTokens,
    durationMs:      out.durationMs,
  };
}

// ─── Internal: shared multi-step loop ──────────────────────────────────────
//
// The screenshot → call Claude → dispatch tool → repeat loop is identical
// for both agent entrypoints — only the prompt, tool set, and `done`
// status enum differ. Centralising it keeps the audit-trail shape uniform
// (each step recorded BEFORE execution, dryRun handling consistent) and
// avoids the kind of silent drift that this whole refactor is fixing.

export interface VisionLoopOptions {
  page:        Page;
  context:     { date: string; location: string };
  sink:        ScreenshotSink;
  dryRun:      boolean;
  maxSteps:    number;
  model:       string;
  anthropic:   Anthropic;
  systemPrompt: string;
  tools:       Anthropic.Tool[];
  validDoneStatuses: Set<string>;
  fallbackStatus:    string;        // used when done() returns an unrecognised status
  screenshotTag:     string;        // disambiguates filenames between concurrent runs on the same page
}

export interface VisionLoopResult {
  status:          string;
  reason?:         string;
  steps:           VisionStep[];
  inputTokens:     number;
  outputTokens:    number;
  cacheReadTokens: number;
  durationMs:      number;
}

export async function runVisionLoop(opts: VisionLoopOptions): Promise<VisionLoopResult> {
  const startedAt   = Date.now();
  const steps:      VisionStep[]              = [];
  const messages:   Anthropic.MessageParam[]  = [];
  let totalInput  = 0;
  let totalOutput = 0;
  let totalCache  = 0;

  const tag = opts.screenshotTag;
  for (let stepIndex = 1; stepIndex <= opts.maxSteps; stepIndex++) {
    const stepStart = Date.now();
    console.log(`[vision-loop ${tag}] step ${stepIndex}/${opts.maxSteps} screenshot…`);
    const shot  = await opts.page.screenshot({ type: 'png', fullPage: false });
    const fname = `${opts.context.date}-${opts.context.location.replace(/\s+/g, '_')}-${opts.screenshotTag}-step${stepIndex}.png`;
    const uri   = await opts.sink.save(fname, shot);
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
      resp = await opts.anthropic.messages.create({
        model:      opts.model,
        max_tokens: 512,
        tools:      opts.tools,
        system: [
          { type: 'text', text: opts.systemPrompt, cache_control: { type: 'ephemeral' } },
        ],
        messages,
      });
    } catch (err: any) {
      console.log(`[vision-loop ${tag}] step ${stepIndex} ANTHROPIC FAILED: ${err?.message ?? err}`);
      return loopFinalize(opts.fallbackStatus, `Anthropic API error on step ${stepIndex}: ${err.message ?? err}`, steps, totalInput, totalOutput, totalCache, startedAt);
    }

    totalInput  += resp.usage.input_tokens;
    totalOutput += resp.usage.output_tokens;
    totalCache  += (resp.usage as any).cache_read_input_tokens ?? 0;
    console.log(`[vision-loop ${tag}] step ${stepIndex} anthropic ok in=${resp.usage.input_tokens} out=${resp.usage.output_tokens} dt=${Date.now() - stepStart}ms`);

    const textBlock     = resp.content.find((b): b is Anthropic.TextBlock => b.type === 'text');
    const toolUseBlocks = resp.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
    const reasoning     = textBlock?.text?.trim() ?? '';

    if (toolUseBlocks.length === 0) {
      console.log(`[vision-loop ${tag}] step ${stepIndex} no tool_use. Text="${reasoning.slice(0, 200)}"`);
      return loopFinalize(opts.fallbackStatus, `Step ${stepIndex}: model returned no tool_use block. Text: ${reasoning.slice(0, 200) || '(empty)'}`, steps, totalInput, totalOutput, totalCache, startedAt);
    }

    // 2026-05-18 cycle 19: refactored to process ALL tool_use blocks in a
    // response (multi-tool batches are common — agent may report several
    // rows or take multiple actions per turn). Anthropic strict invariant:
    // every tool_use needs a tool_result in the NEXT user message. Earlier
    // single-tool implementation orphaned the rest and crashed the next
    // API call with HTTP 400.
    messages.push({ role: 'assistant', content: resp.content });

    const toolResults: any[] = [];
    let doneStatus: string | null = null;
    let doneReason: string | undefined;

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

      if (toolUseBlock.name === 'done') {
        const input  = toolUseBlock.input as { status?: string; reason?: string };
        const status = (input.status && opts.validDoneStatuses.has(input.status)) ? input.status : opts.fallbackStatus;
        doneStatus = status;
        doneReason = input.reason;
        console.log(`[vision-loop ${tag}] step ${stepIndex} DONE status=${status} reason="${(input.reason ?? '').slice(0, 200)}"`);
        toolResults.push({ type: 'tool_result', tool_use_id: toolUseBlock.id, content: 'done acknowledged' });
        continue;
      }

      if (toolUseBlock.name === 'click') {
        const input = toolUseBlock.input as { x?: number; y?: number };
        const x = Number(input.x);
        const y = Number(input.y);
        let toolResultText: string;
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          toolResultText = `error: invalid coordinates x=${input.x} y=${input.y}`;
        } else if (opts.dryRun) {
          toolResultText = `dryRun=true; would have clicked (${x}, ${y}). UI not advanced.`;
        } else {
          try {
            await opts.page.mouse.click(x, y);
            await opts.page.waitForTimeout(POST_CLICK_SETTLE_MS);
            toolResultText = `clicked (${x}, ${y}); UI settled ${POST_CLICK_SETTLE_MS}ms`;
          } catch (err: any) {
            toolResultText = `click(${x}, ${y}) threw: ${err.message ?? err}`;
          }
        }
        toolResults.push({ type: 'tool_result', tool_use_id: toolUseBlock.id, content: toolResultText });
        continue;
      }

      if (toolUseBlock.name === 'type') {
        const input = toolUseBlock.input as { x?: number; y?: number; value?: string };
        const x   = Number(input.x);
        const y   = Number(input.y);
        const val = String(input.value ?? '');
        let toolResultText: string;
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          toolResultText = `error: invalid coordinates x=${input.x} y=${input.y}`;
        } else if (val.length === 0 || val.length > 32) {
          toolResultText = `error: value length ${val.length} not in [1, 32]`;
        } else if (opts.dryRun) {
          toolResultText = `dryRun=true; would have typed "${val}" at (${x}, ${y}). UI not advanced.`;
        } else {
          try {
            await opts.page.mouse.click(x, y, { clickCount: 3 });
            await opts.page.waitForTimeout(150);
            await opts.page.keyboard.type(val);
            await opts.page.waitForTimeout(POST_CLICK_SETTLE_MS);
            toolResultText = `typed "${val}" at (${x}, ${y}); UI settled ${POST_CLICK_SETTLE_MS}ms`;
          } catch (err: any) {
            toolResultText = `type(${x}, ${y}, "${val}") threw: ${err.message ?? err}`;
          }
        }
        toolResults.push({ type: 'tool_result', tool_use_id: toolUseBlock.id, content: toolResultText });
        continue;
      }

      if (toolUseBlock.name === 'wait_ms') {
        const input = toolUseBlock.input as { ms?: number };
        const ms = Math.max(0, Math.min(MAX_WAIT_MS, Number(input.ms) || 0));
        await opts.page.waitForTimeout(ms);
        toolResults.push({ type: 'tool_result', tool_use_id: toolUseBlock.id, content: `waited ${ms}ms` });
        continue;
      }

      toolResults.push({ type: 'tool_result', tool_use_id: toolUseBlock.id, content: `error: unknown tool ${toolUseBlock.name}`, is_error: true });
    }

    messages.push({ role: 'user', content: toolResults });

    if (doneStatus) {
      return loopFinalize(doneStatus, doneReason, steps, totalInput, totalOutput, totalCache, startedAt);
    }

    const unknown = toolUseBlocks.find(t => !['done','click','type','wait_ms'].includes(t.name));
    if (unknown) {
      return loopFinalize(opts.fallbackStatus, `unknown tool: ${unknown.name}`, steps, totalInput, totalOutput, totalCache, startedAt);
    }
  }

  return loopFinalize(opts.fallbackStatus, `step cap (${opts.maxSteps}) reached without done()`, steps, totalInput, totalOutput, totalCache, startedAt);
}

function loopFinalize(
  status:        string,
  reason:        string | undefined,
  steps:         VisionStep[],
  totalInput:    number,
  totalOutput:   number,
  totalCache:    number,
  startedAt:     number,
): VisionLoopResult {
  return {
    status,
    reason,
    steps,
    inputTokens:     totalInput,
    outputTokens:    totalOutput,
    cacheReadTokens: totalCache,
    durationMs:      Date.now() - startedAt,
  };
}
