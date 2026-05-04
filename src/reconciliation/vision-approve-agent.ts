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
  tool:            'click' | 'wait_ms' | 'done';
  params:          Record<string, unknown>;
  reasoning:       string;
  screenshotUri:   string;
  executedAt:      string;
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
const SYSTEM_PROMPT = `You are a control agent for the R365 Daily Sales Summary "Approve" UI.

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

const TOOLS: Anthropic.Tool[] = [
  {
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
  },
  {
    name: 'wait_ms',
    description: 'Pause for UI updates. Values above 2000 are clamped.',
    input_schema: {
      type: 'object',
      properties: {
        ms: { type: 'number', description: 'milliseconds to wait, clamped to [0, 2000]' },
      },
      required: ['ms'],
    },
  },
  {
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
  },
];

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
  const anthropic   = opts.anthropic ?? defaultAnthropic();
  const maxSteps    = opts.maxSteps ?? DEFAULT_MAX_STEPS;
  const model       = opts.model    ?? DEFAULT_MODEL;
  const startedAt   = Date.now();

  const steps:   VisionStep[]                    = [];
  const messages: Anthropic.MessageParam[]       = [];
  let totalInput  = 0;
  let totalOutput = 0;
  let totalCache  = 0;

  for (let stepIndex = 1; stepIndex <= maxSteps; stepIndex++) {
    // 1. Take screenshot of CURRENT state — captures result of any previous action.
    const shot   = await opts.page.screenshot({ type: 'png', fullPage: false });
    const fname  = `${opts.context.date}-${opts.context.location.replace(/\s+/g, '_')}-step${stepIndex}.png`;
    const uri    = await opts.sink.save(fname, shot);

    // 2. Append the screenshot to the conversation.
    messages.push({
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: shot.toString('base64') } },
        { type: 'text',  text: `Step ${stepIndex} of ${maxSteps}. Decide the next action.` },
      ],
    });

    // 3. Ask Claude.
    let resp: Anthropic.Message;
    try {
      resp = await anthropic.messages.create({
        model,
        max_tokens: 512,
        tools: TOOLS,
        system: [
          { type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } },
        ],
        messages,
      });
    } catch (err: any) {
      return finalize({
        status: 'failed',
        reason: `Anthropic API error on step ${stepIndex}: ${err.message ?? err}`,
        steps, totalInput, totalOutput, totalCache, startedAt,
      });
    }

    totalInput  += resp.usage.input_tokens;
    totalOutput += resp.usage.output_tokens;
    totalCache  += (resp.usage as any).cache_read_input_tokens ?? 0;

    // 4. Parse response.
    const textBlock     = resp.content.find((b): b is Anthropic.TextBlock      => b.type === 'text');
    const toolUseBlock  = resp.content.find((b): b is Anthropic.ToolUseBlock   => b.type === 'tool_use');
    const reasoning     = textBlock?.text?.trim() ?? '';

    if (!toolUseBlock) {
      return finalize({
        status: 'failed',
        reason: `Step ${stepIndex}: model returned no tool_use block. Text: ${reasoning.slice(0, 200) || '(empty)'}`,
        steps, totalInput, totalOutput, totalCache, startedAt,
      });
    }

    // 5. Record the step (BEFORE executing — so if execution throws, the trail is intact).
    const step: VisionStep = {
      index:         stepIndex,
      tool:          toolUseBlock.name as VisionStep['tool'],
      params:        (toolUseBlock.input as Record<string, unknown>) ?? {},
      reasoning,
      screenshotUri: uri,
      executedAt:    new Date().toISOString(),
    };
    steps.push(step);

    // 6. Append assistant message so multi-turn context is intact.
    messages.push({ role: 'assistant', content: resp.content });

    // 7. Execute the tool.
    if (toolUseBlock.name === 'done') {
      const input = toolUseBlock.input as { status?: string; reason?: string };
      const status = (input.status === 'approved' || input.status === 'already_approved' || input.status === 'failed')
        ? input.status as VisionApproveStatus
        : 'failed';
      return finalize({
        status,
        reason: input.reason,
        steps, totalInput, totalOutput, totalCache, startedAt,
      });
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
      messages.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: toolUseBlock.id, content: toolResultText }],
      });
      continue;
    }

    if (toolUseBlock.name === 'wait_ms') {
      const input = toolUseBlock.input as { ms?: number };
      const ms = Math.max(0, Math.min(MAX_WAIT_MS, Number(input.ms) || 0));
      await opts.page.waitForTimeout(ms);
      messages.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: toolUseBlock.id, content: `waited ${ms}ms` }],
      });
      continue;
    }

    // Unknown tool — coerce to failed.
    return finalize({
      status: 'failed',
      reason: `unknown tool: ${toolUseBlock.name}`,
      steps, totalInput, totalOutput, totalCache, startedAt,
    });
  }

  // Step cap reached without done().
  return finalize({
    status: 'failed',
    reason: `step cap (${maxSteps}) reached without done()`,
    steps, totalInput, totalOutput, totalCache, startedAt,
  });
}

function finalize(p: {
  status: VisionApproveStatus;
  reason?: string;
  steps: VisionStep[];
  totalInput: number;
  totalOutput: number;
  totalCache: number;
  startedAt: number;
}): VisionApproveResult {
  return {
    status:          p.status,
    reason:          p.reason,
    steps:           p.steps,
    inputTokens:     p.totalInput,
    outputTokens:    p.totalOutput,
    cacheReadTokens: p.totalCache,
    durationMs:      Date.now() - p.startedAt,
  };
}
