// Vision agents and DOM helpers for the Uber reconciliation graph.
//
// Two flavors of agent live here:
//
//   1. Vision-driven (multi-step click/type loops): UEM Pay-breakdown scrape,
//      Bank-Deposit field setters, Adjustment-row add, Approve click.
//      These reuse the shared `runVisionLoop` from `vision-approve-agent.ts`
//      so the audit-trail shape is identical to the DSS flow.
//
//   2. DOM-only (one-shot Playwright reads): Undeposited grid enumeration,
//      checkbox tick, Deposit-total read, Unapprove API call. These prefer
//      stable Kendo selectors over vision when the data shape is tabular
//      and deterministic. Vision is reserved for the cases where the UI
//      makes a structural decision (autocomplete picks, dropdown openings,
//      banner detection) that a CSS selector alone can't resolve.
//
// All functions are pure transports between the LangGraph nodes and the
// browser. None of them mutate audit state directly — they return
// structured results and the calling node persists.

import Anthropic from '@anthropic-ai/sdk';
import type { Page } from 'playwright';

import type { ScreenshotSink, VisionStep } from './vision-approve-agent.js';
import { runVisionLoop } from './vision-approve-agent.js';
import type { AdjustmentRow, UberPayout, UndepositedRow } from './uber-commit-types.js';

const DEFAULT_MODEL = 'claude-sonnet-4-6';
const DEFAULT_MAX_STEPS_SCRAPE = 4;
const DEFAULT_MAX_STEPS_FIELD  = 6;
const DEFAULT_MAX_STEPS_APPROVE = 6;

let _anthropic: Anthropic | null = null;
function defaultAnthropic(): Anthropic {
  if (!_anthropic) {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new Error('ANTHROPIC_API_KEY is required for uber-vision-agents');
    }
    _anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return _anthropic;
}

// ═══════════════════════════════════════════════════════════════════════════
// UEM Pay-breakdown scrape (vision)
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
      settlementDate:                { type: 'string', description: 'ISO YYYY-MM-DD of the Uber settlement date (the "next payout" date may serve as a proxy)' },
      transactionId:                 { type: 'string', description: 'Uber Transaction ID visible under the breakdown' },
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
  description: 'Call AFTER report_payout to terminate. Status "scraped" if the breakdown was fully read; "failed" if the breakdown is partially obscured / data missing.',
  input_schema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['scraped', 'failed'] },
      reason: { type: 'string' },
    },
    required: ['status'],
  },
};

const SYSTEM_PROMPT_SCRAPE = `You are a control agent for the Uber Eats Manager "Payouts" page.

OBJECTIVE: Read every value in the Pay breakdown panel for the active store and active pay period, then call report_payout with the parsed numbers and call done(status="scraped").

CRITICAL RULES:

1. The breakdown panel has these labelled rows: Earnings, Marketing, Uber Fees, Net Order Error Adjustments, Net Taxes (expandable: Tax on Earnings, Tax on Net Order Error Adjustments, Marketplace Facilitator Tax), Total payout.

   Note: UEM sometimes labels the headline row "Total payout" and sometimes "Total Net Pay" — they refer to the same number. Read whichever label is present.

2. Many rows show their amount in a right-aligned column. If a row is collapsed and you cannot see its sub-rows, CLICK the row's caret arrow on the LEFT side (around x=1165) to expand. This is required to read the three Net Taxes sub-rows.

3. Signs matter:
   - Marketing, Uber Fees, Net Order Error Adjustments, Marketplace Facilitator Tax, Tax on Net Order Error Adjustments → report as NEGATIVE numbers.
   - Earnings, Tax on Earnings → POSITIVE.
   - Net Taxes is usually \$0.00 by construction.

4. settlementDate: the page shows "Your next payout is May 18, 2026" near the top. Use that date converted to ISO (YYYY-MM-DD).

5. transactionId: a string like "A8F7NHKPOD8TQ5Y" rendered next to the Pay-breakdown heading.

6. If the right-side panel is collapsed/hidden, CLICK to expand it BEFORE calling report_payout.

7. Always include a one-sentence text observation BEFORE each tool call describing what you see (this becomes part of the audit log).

8. You have a hard step cap. Once you have called report_payout, the next call must be done().`;

export async function runVisionScrapeUemPayout(
  opts: VisionScrapeUemPayoutOptions,
): Promise<VisionScrapeUemPayoutResult> {
  // We extend the shared loop with the bespoke `report_payout` tool by
  // intercepting it: the loop treats `done` as terminal; we install a
  // local wrapper that captures the report_payout call into closure
  // state, then expects `done` to follow.
  let captured: UberPayout | null = null;
  const captureTool: Anthropic.Tool = {
    ...TOOL_REPORT_PAYOUT,
    // Same shape; we just need a hook that the loop can find. The shared
    // loop only knows click/type/wait_ms/done — we adapt by post-processing.
    // Concretely: we wrap the page object so that report_payout becomes a
    // pseudo-tool. Since the shared loop doesn't support that, we route
    // through a thin local loop here instead.
    description: TOOL_REPORT_PAYOUT.description,
    input_schema: TOOL_REPORT_PAYOUT.input_schema,
  };

  const startedAt = Date.now();
  const steps: VisionStep[] = [];
  const messages: Anthropic.MessageParam[] = [];
  const anthropic = opts.anthropic ?? defaultAnthropic();
  const maxSteps  = opts.maxSteps ?? DEFAULT_MAX_STEPS_SCRAPE;
  const model     = opts.model ?? DEFAULT_MODEL;
  const tools     = [captureTool, TOOL_DONE_SCRAPE, CLICK_TOOL, WAIT_TOOL];
  const validDone = new Set(['scraped', 'failed']);

  for (let stepIndex = 1; stepIndex <= maxSteps; stepIndex++) {
    const shot  = await opts.page.screenshot({ type: 'png', fullPage: false });
    const fname = `${opts.runId}-uem-scrape-step${stepIndex}.png`;
    const uri   = await opts.sink.save(fname, shot);

    messages.push({
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: shot.toString('base64') } },
        { type: 'text',  text: `Step ${stepIndex} of ${maxSteps}. Decide the next action.` },
      ],
    });

    let resp: Anthropic.Message;
    try {
      resp = await anthropic.messages.create({
        model,
        max_tokens: 512,
        tools,
        system: [{ type: 'text', text: SYSTEM_PROMPT_SCRAPE, cache_control: { type: 'ephemeral' } }],
        messages,
      });
    } catch (err: any) {
      return { status: 'failed', reason: `Anthropic API error step ${stepIndex}: ${err.message ?? err}`, steps };
    }

    const textBlock    = resp.content.find((b): b is Anthropic.TextBlock    => b.type === 'text');
    const toolUseBlock = resp.content.find((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
    const reasoning    = textBlock?.text?.trim() ?? '';

    if (!toolUseBlock) {
      return { status: 'failed', reason: `Step ${stepIndex}: no tool_use. Text="${reasoning.slice(0, 200)}"`, steps };
    }

    steps.push({
      index: stepIndex,
      tool:  toolUseBlock.name as VisionStep['tool'],
      params: (toolUseBlock.input as Record<string, unknown>) ?? {},
      reasoning,
      screenshotUri: uri,
      executedAt: new Date().toISOString(),
    });
    messages.push({ role: 'assistant', content: resp.content });

    if (toolUseBlock.name === 'report_payout') {
      const input = toolUseBlock.input as Partial<UberPayout>;
      // Validate required fields are numbers.
      const required: (keyof UberPayout)[] = [
        'totalPayout', 'earnings', 'marketing', 'uberFees',
        'netOrderErrorAdjustments', 'netTaxes',
        'taxOnEarnings', 'taxOnNetOrderErrorAdjustments', 'marketplaceFacilitatorTax',
      ];
      for (const k of required) {
        if (typeof (input as any)[k] !== 'number' || !Number.isFinite((input as any)[k])) {
          return { status: 'failed', reason: `report_payout missing/invalid field: ${k}`, steps };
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
      messages.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: toolUseBlock.id, content: 'payout captured; call done(status="scraped") to finish' }],
      });
      continue;
    }

    if (toolUseBlock.name === 'done') {
      const input = toolUseBlock.input as { status?: string; reason?: string };
      const status = input.status && validDone.has(input.status) ? input.status : 'failed';
      if (status === 'scraped' && !captured) {
        return { status: 'failed', reason: 'agent called done(scraped) without report_payout', steps };
      }
      if (status === 'failed') return { status: 'failed', reason: input.reason ?? 'agent reported failure', steps };
      return { status: 'scraped', payout: captured!, steps };
    }

    if (toolUseBlock.name === 'click') {
      const input = toolUseBlock.input as { x?: number; y?: number };
      const x = Number(input.x), y = Number(input.y);
      let result: string;
      if (!Number.isFinite(x) || !Number.isFinite(y)) result = `error: bad coords`;
      else {
        try { await opts.page.mouse.click(x, y); await opts.page.waitForTimeout(600); result = `clicked (${x},${y})`; }
        catch (err: any) { result = `click threw: ${err.message ?? err}`; }
      }
      messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseBlock.id, content: result }] });
      continue;
    }

    if (toolUseBlock.name === 'wait_ms') {
      const ms = Math.max(0, Math.min(2000, Number((toolUseBlock.input as any).ms) || 0));
      await opts.page.waitForTimeout(ms);
      messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseBlock.id, content: `waited ${ms}ms` }] });
      continue;
    }

    return { status: 'failed', reason: `unknown tool: ${toolUseBlock.name}`, steps };
  }

  return { status: 'failed', reason: `step cap (${maxSteps}) reached without done()`, steps };
}

// ═══════════════════════════════════════════════════════════════════════════
// Bank-Deposit field setters (vision)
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
  'checking-account': `OBJECTIVE: Type the value VAL into the "Checking Account" autocomplete field of the R365 Bank Deposit form, then click the matching dropdown item so the value binds.

RULES:
1. Find the input labelled "Checking Account *" near the top of the form.
2. Click the field, then call type({x, y, value=VAL_PREFIX}) where VAL_PREFIX is the FIRST 2-3 characters of VAL — this triggers the autocomplete dropdown without overwhelming it.
3. WAIT for the dropdown to render, then CLICK the matching item that contains the full VAL string.
4. Verify the bound chip displays the full VAL before calling done(status="set").
5. If after 3 attempts the dropdown doesn't render or the value can't be bound, call done(status="failed").`,
  'location': `OBJECTIVE: Set the "Location" dropdown of the R365 Bank Deposit form to VAL.

RULES:
1. Click the field labelled "Location *".
2. Type the location code (the first 2 digits, e.g. "21") into the search.
3. Click the dropdown item that matches VAL exactly.
4. Verify the binding before done().`,
  'date': `OBJECTIVE: Set the "Date" field of the R365 Bank Deposit form to VAL (ISO YYYY-MM-DD).

RULES:
1. Click the Date field. It is the second-from-top input.
2. The field expects MM/DD/YYYY. Convert VAL accordingly and triple-click + type.
3. Press Tab to commit. Verify the field re-renders the same date.
4. If the calendar picker opens, you can navigate it with clicks instead.`,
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
  description: 'Triple-click input field at (x,y) and type `value`. Use the autocomplete-friendly approach: type only the prefix, then click the dropdown match.',
  input_schema: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, value: { type: 'string', maxLength: 32 } }, required: ['x', 'y', 'value'] },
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
// Approve Bank Deposit (vision)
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
1. The Approve control is a DROPDOWN with THREE menu items (verified from frames 0195/0196 of the 2026-05-14 walkthrough): "Approve" / "Approve and New" / "Approve and Close". Click the FIRST item — plain "Approve". Do NOT click "Approve and Close" — that variant closes the form, which prevents the downstream verify_post_approve gate from re-reading the Deposit Total. Carlos selects "Approve and Close" manually because he doesn't have an automated post-approve gate; the agent must NOT.
2. First click OPENS the dropdown; SECOND click on the "Approve" item is what fires the action.
3. After the approve click, an "Approving..." spinner appears for ~1-2 seconds (frame 0197). Wait for it to clear before judging outcome.
4. Watch for the green "Approved Successfully" banner OR a red error toast. Only call done(status="approved") after seeing the green banner.
5. If a red error toast appears, call done(status="failed", reason="<exact toast text>").
6. If you cannot find the Approve dropdown, call done(status="failed").
7. Always include a one-sentence text observation before each tool call.`;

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
// DOM-only helpers (Kendo grid + Deposit Total + Unapprove API)
// ═══════════════════════════════════════════════════════════════════════════

/** Read the Undeposited Payments grid, applying the UberEats Payment Method
 *  filter first if it isn't already. Returns rows as the grid currently
 *  displays them; the caller computes inPeriod. */
export async function readUndepositedGrid(args: { page: Page }): Promise<UndepositedRow[]> {
  const { page } = args;
  // Ensure the UberEats filter is active. The column-filter button uses an
  // SVG icon with aria-label "Filter" — Kendo wires it via the header cell.
  await ensureUberEatsFilter(page);

  return await page.$$eval('div.k-grid-content tr.k-master-row', (trs) => {
    const out: { date: string; amount: number; r365TxnId: string; inPeriod: boolean }[] = [];
    for (const tr of trs as HTMLTableRowElement[]) {
      const cells = tr.querySelectorAll('td');
      if (cells.length < 4) continue;
      const dateText   = cells[1]?.textContent?.trim() ?? '';
      const amountText = cells[2]?.textContent?.replace(/,/g, '').trim() ?? '';
      const txnIdCell  = tr.getAttribute('data-uid') ?? '';
      const amount     = Number(amountText);
      if (!dateText || !Number.isFinite(amount)) continue;
      // Date is rendered "MM/DD/YYYY"; convert to ISO.
      const [mm, dd, yyyy] = dateText.split('/');
      const iso = yyyy && mm && dd ? `${yyyy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}` : dateText;
      out.push({ date: iso, amount, r365TxnId: txnIdCell, inPeriod: false });
    }
    return out;
  });
}

async function ensureUberEatsFilter(page: Page): Promise<void> {
  // Conservative: open the Payment Method header filter, tick UberEats only,
  // hit "Filter". Idempotent — if already filtered, the dropdown shows the
  // same state and we still re-confirm.
  const headerCell = page.locator('th:has-text("Payment Method")').first();
  if (!(await headerCell.isVisible({ timeout: 5000 }).catch(() => false))) return; // grid not loaded
  await headerCell.locator('.k-filter-icon, [aria-label="Filter"]').first().click({ timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(400);
  const ubereatsCheckbox = page.locator('label:has-text("UberEats") input[type="checkbox"]').first();
  if (await ubereatsCheckbox.isVisible({ timeout: 3000 }).catch(() => false)) {
    const checked = await ubereatsCheckbox.isChecked().catch(() => false);
    if (!checked) await ubereatsCheckbox.check({ force: true }).catch(() => {});
    // Untick any other tender boxes ticked alongside (rare).
    for (const other of ['DoorDash', 'Check', 'Deposit']) {
      const cb = page.locator(`label:has-text("${other}") input[type="checkbox"]`).first();
      if (await cb.isVisible({ timeout: 1000 }).catch(() => false)) {
        const c = await cb.isChecked().catch(() => false);
        if (c) await cb.uncheck({ force: true }).catch(() => {});
      }
    }
    await page.locator('button:has-text("Filter")').first().click({ timeout: 3000 }).catch(() => {});
  }
  await page.waitForTimeout(600);
}

/** Tick the named rows by data-uid. Returns the rows currently ticked
 *  (subset of all visible rows). */
export async function tickGridRows(args: { page: Page; r365TxnIds: string[] }): Promise<UndepositedRow[]> {
  const { page, r365TxnIds } = args;
  for (const uid of r365TxnIds) {
    const checkbox = page.locator(`tr[data-uid="${uid}"] input[type="checkbox"]`).first();
    if (!(await checkbox.isVisible({ timeout: 5000 }).catch(() => false))) {
      throw new Error(`row not visible: ${uid}`);
    }
    const checked = await checkbox.isChecked().catch(() => false);
    if (!checked) await checkbox.check({ force: true });
  }
  // Re-read the grid to confirm.
  const all = await readUndepositedGrid({ page });
  const wanted = new Set(r365TxnIds);
  return all.filter(r => wanted.has(r.r365TxnId));
}

/** Switch to Adjustments tab and add one adjustment row. Uses DOM-driven
 *  Kendo interactions where stable; only falls back to vision for the
 *  account-autocomplete pick. */
export async function addAdjustmentRow(args: { page: Page; row: AdjustmentRow }): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { page, row } = args;
  try {
    await page.locator('text=Adjustments').first().click({ timeout: 5000 });
    await page.waitForTimeout(300);

    // Account autocomplete — type the account code prefix (first 5 digits)
    // then click the matching item.
    const acctInput = page.locator('[placeholder*="Select Account"], input[role="combobox"]').first();
    await acctInput.click({ timeout: 5000 });
    const acctPrefix = row.glAccount.slice(0, 5);
    await acctInput.fill(acctPrefix);
    await page.waitForTimeout(400);
    const dropdownItem = page.locator(`li.k-list-item:has-text("${row.glAccount.slice(0, 16)}")`).first();
    if (!(await dropdownItem.isVisible({ timeout: 5000 }).catch(() => false))) {
      return { ok: false, reason: `account autocomplete did not surface "${row.glAccount}"` };
    }
    await dropdownItem.click({ timeout: 5000 });

    // Amount cell — Kendo numeric field. Triple-click + type with real
    // keyboard events so dirty-checks fire.
    const amountInput = page.locator('input[role="spinbutton"], .k-numerictextbox input').first();
    await amountInput.click({ clickCount: 3, timeout: 5000 });
    await amountInput.fill(String(row.amount.toFixed(2)));
    await page.keyboard.press('Tab');

    // Click the "Add" button on the adjustments toolbar.
    await page.locator('button:has-text("Add")').first().click({ timeout: 5000 });
    await page.waitForTimeout(400);

    // Confirm the row appears.
    const added = page.locator(`tr:has-text("${row.glAccount.slice(0, 16)}")`).first();
    if (!(await added.isVisible({ timeout: 5000 }).catch(() => false))) {
      return { ok: false, reason: `adjustment row for "${row.glAccount}" did not appear in the grid` };
    }
    return { ok: true };
  } catch (err: any) {
    return { ok: false, reason: `addAdjustmentRow threw: ${err.message ?? err}` };
  }
}

/** Read the form's bottom-right Deposit Total. Numeric only. */
export async function readDepositTotal(args: { page: Page }): Promise<number> {
  const { page } = args;
  const text = await page.locator('text=Deposit Total').first().locator('xpath=following-sibling::*[1]')
                        .innerText({ timeout: 10_000 })
                        .catch(() => '');
  const cleaned = text.replace(/[^0-9.-]/g, '');
  const n = Number(cleaned);
  if (!Number.isFinite(n)) throw new Error(`Deposit Total unreadable; raw text="${text}"`);
  return n;
}

/** Reverse a previously-Approved BD by calling R365's unapprove probe.
 *  Idempotent — already-Unapproved is a no-op. */
export async function unapproveBd(args: { page: Page; bdNumber: string }): Promise<void> {
  const { page, bdNumber } = args;
  // Click the Approve dropdown (now reading "Approved") and pick "Unapprove".
  await page.locator('[data-testid="bd-approve-dropdown"], button:has-text("Approve")').first().click({ timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(400);
  const unapproveItem = page.locator('li:has-text("Unapprove"), [role="menuitem"]:has-text("Unapprove")').first();
  if (await unapproveItem.isVisible({ timeout: 3000 }).catch(() => false)) {
    await unapproveItem.click({ timeout: 5000 });
    // Wait for the form header to reflect Unapproved.
    await page.locator('text=Unapproved').first().waitFor({ timeout: 10_000 }).catch(() => {});
  }
  // No-op if not currently Approved — leave as is. The caller does not
  // distinguish "successfully unapproved" from "wasn't approved to begin
  // with"; both leave the form in the safe state.
  void bdNumber;
}

// ─── R365 Bank Deposits list scraper ────────────────────────────────────
//
// Used by uber-r365-bd-scan-graph to populate the existing-BD cache that
// closes the R-UBER-7 invariant gap. Navigates to R365's Bank Deposits
// list page, applies date + status filters, and DOM-extracts each row.
//
// Why DOM and not vision: Kendo grids expose stable structure
// (k-master-row + cell ordinals) that's faster + cheaper than screenshot
// reads. We fall back to vision-driven navigation if the URL/selector
// drifts but the grid itself is read directly. Same hybrid as
// readUndepositedGrid above.
//
// Date filter strategy: R365's Bank Deposit list defaults to "last 30 days".
// Per plan decision #2 we want 12 weeks, so we set the from-date picker
// after page load. The grid auto-refreshes once the date binds.

const R365_BD_LIST_URL = 'https://caobakerycafe.restaurant365.com/#/forms/BankDepositList';

export async function scrapeR365BdList(args: {
  page:     Page;
  sinceISO: string;            // ISO YYYY-MM-DD lower bound
  sink:     ScreenshotSink;
  runId:    string;
}): Promise<Array<{
  bdNumber:        string;
  locationCode:    string;
  settlementDate:  string;
  depositTotal:    number;
  checkingAccount: string;
  status:          'Approved' | 'Unapproved';
}>> {
  const { page, sinceISO } = args;
  await page.goto(R365_BD_LIST_URL, { waitUntil: 'load', timeout: 60_000 }).catch(() => {});

  // Try to widen the date filter. R365 has a date-range picker at the top
  // of the list. The selector is a moving target; we attempt the common
  // shapes and fall through if none match — the default 30-day window is
  // still useful for the most-recent-period check.
  try {
    const fromInput = page.locator('input[name*="StartDate"], input[name*="FromDate"], input[aria-label*="From"]').first();
    if (await fromInput.isVisible({ timeout: 4000 }).catch(() => false)) {
      const [yyyy, mm, dd] = sinceISO.split('-');
      const us = `${mm}/${dd}/${yyyy}`;
      await fromInput.click({ timeout: 3000 }).catch(() => {});
      await fromInput.fill('', { timeout: 3000 }).catch(() => {});
      await fromInput.type(us, { delay: 30 });
      await page.keyboard.press('Tab');
      await page.waitForTimeout(1200);
    }
  } catch { /* date filter is best-effort */ }

  // Wait for the grid to render at least one row OR an empty-state.
  await page.waitForSelector('div.k-grid-content tr.k-master-row, div.k-grid-norecords', { timeout: 30_000 }).catch(() => {});

  // DOM-extract. Header layout per Carlos's R365 view:
  //   col 0: checkbox
  //   col 1: BD Number (e.g. "BD072305")
  //   col 2: Date (MM/DD/YYYY)
  //   col 3: Checking Account
  //   col 4: Location
  //   col 5: Deposit Total
  //   col 6: Status ("Approved" / "Unapproved")
  // Column order may drift between R365 versions; we read by data-field if
  // present, else by ordinal.
  return await page.$$eval('div.k-grid-content tr.k-master-row', (trs) => {
    const out: Array<{
      bdNumber:        string;
      locationCode:    string;
      settlementDate:  string;
      depositTotal:    number;
      checkingAccount: string;
      status:          'Approved' | 'Unapproved';
    }> = [];

    function isoFromUs(us: string): string {
      const m = us.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
      if (!m) return us.trim();
      const [, mm, dd, yyyy] = m;
      return `${yyyy}-${mm.padStart(2,'0')}-${dd.padStart(2,'0')}`;
    }
    function num(s: string): number {
      const v = Number((s || '').replace(/[^0-9.-]/g, ''));
      return Number.isFinite(v) ? v : 0;
    }
    function readByField(tr: HTMLTableRowElement, field: string): string {
      const cell = tr.querySelector(`td[data-field="${field}"]`) as HTMLElement | null;
      return cell?.textContent?.trim() ?? '';
    }

    for (const trEl of trs as HTMLTableRowElement[]) {
      const cells = Array.from(trEl.querySelectorAll('td')) as HTMLTableCellElement[];
      if (cells.length < 5) continue;

      // Prefer data-field; fall back to ordinal layout.
      const number  = readByField(trEl, 'Number')    || cells[1]?.textContent?.trim() || '';
      const dateUs  = readByField(trEl, 'Date')      || cells[2]?.textContent?.trim() || '';
      const chkAcc  = readByField(trEl, 'GLAccount') || cells[3]?.textContent?.trim() || '';
      const loc     = readByField(trEl, 'Location')  || cells[4]?.textContent?.trim() || '';
      const total   = readByField(trEl, 'Amount')    || cells[5]?.textContent?.trim() || '';
      const stat    = readByField(trEl, 'Status')    || cells[6]?.textContent?.trim() || '';

      if (!number) continue;
      const status = /approve/i.test(stat) && !/unapproved/i.test(stat) ? 'Approved' : 'Unapproved';
      out.push({
        bdNumber:        number,
        locationCode:    loc,
        settlementDate:  isoFromUs(dateUs),
        depositTotal:    num(total),
        checkingAccount: chkAcc,
        status,
      });
    }
    return out;
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// Open a new Bank Deposit form (vision-driven Create → Banking → Deposit)
// ═══════════════════════════════════════════════════════════════════════════
//
// R365's hash-based deep-link URLs no longer route to the BD form. The
// only reliable way to open a fresh BD is the menu trail Carlos uses:
// click "Create" (top-right of the page), hover/click "Banking" in the
// dropdown, then click "Deposit" / "Bank Deposit" in the submenu. The
// selectors for these buttons drift between R365 releases, so we drive
// the trail via vision agent — Claude reads the screenshot and clicks
// by pixel.
//
// Success criterion: after the trail, a Bank Deposit form is rendered
// (the "Checking Account" or "GL Account" autocomplete is visible). The
// agent reports done(status="opened") then; the caller reads the BD
// number off the URL or page text.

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
  | { status: 'opened'; steps: VisionStep[] }
  | { status: 'failed'; reason: string; steps: VisionStep[] };

const SYSTEM_PROMPT_OPEN_BD = `You are a control agent driving Restaurant365 (R365) to open a new Bank Deposit form.

OBJECTIVE: From the R365 home page, click "Create" (top-right area), then "Banking", then "Deposit" (or "Bank Deposit"). When the Bank Deposit form is visible (header reads "Bank Deposit", a Checking Account autocomplete is present, and the URL contains "/BankDeposit" or similar), call done(status="opened").

CRITICAL RULES:
1. The "Create" button is typically in the top-right of the R365 chrome. It may render as a "+ Create" button, a plus icon, or labelled with words like "New" / "Add". Click it FIRST.
2. After clicking Create, a dropdown menu appears. Look for "Banking" (a tab or category header). Click it.
3. The Banking submenu lists multiple items — look for "Deposit" or "Bank Deposit". Click the one that's specifically for deposits.
4. The form will navigate (URL changes, page reloads). Wait ~1 second after each click for the SPA to react before the next click.
5. The form is "open" when you see a Bank Deposit page with empty fields for Checking Account, Location, Date, and Deposit Total.
6. If a modal blocks the menu ("Session expiring", "Release notes", "Action required") — click any "Close", "Dismiss", "X", or press Escape via wait_ms first if you must (no key tool — just click the close button).
7. If you cannot find Create → Banking → Deposit after 6 attempts, call done(status="failed", reason="<what you saw>").
8. Always include a one-sentence text observation describing what you see before each click.`;

const TOOL_DONE_OPEN_BD: Anthropic.Tool = {
  name: 'done',
  description: 'Finish only after the Bank Deposit form is visibly rendered (Checking Account field present) — or when you have determined the menu trail is impossible.',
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
  // Optional pre-nav. The driver typically navigates to /react/home before
  // calling us; this is a belt-and-braces guard for callers that don't.
  if (opts.homeUrl) {
    await opts.page.goto(opts.homeUrl, { waitUntil: 'load', timeout: 60_000 }).catch(() => {});
  }
  const result = await runVisionLoop({
    page:      opts.page,
    context:   { date: 'bd-open', location: opts.runId },
    sink:      opts.sink,
    dryRun:    false,
    maxSteps:  opts.maxSteps ?? 12,
    model:     DEFAULT_MODEL,
    anthropic: opts.anthropic ?? defaultAnthropic(),
    systemPrompt:  SYSTEM_PROMPT_OPEN_BD,
    tools:         [CLICK_TOOL, WAIT_TOOL, TOOL_DONE_OPEN_BD],
    validDoneStatuses: new Set(['opened', 'failed']),
    fallbackStatus:    'failed',
    screenshotTag:     'open-bd',
  });
  if (result.status === 'opened') return { status: 'opened', steps: result.steps };
  return { status: 'failed', reason: result.reason ?? 'unknown', steps: result.steps };
}
