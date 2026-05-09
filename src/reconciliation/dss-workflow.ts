// DSS Reconciliation Workflow
// Deterministic daily workflow — no LLM until the summary.
//
// Steps:
//   1. Pull R365 "In Progress" rows for the target date from MongoDB
//   2. Fetch Toast POS net sales via API for the same locations/date
//   3. Launch Playwright — login to R365, check Journal Entry balance per location
//   4. Assemble comparison results
//   5. Ask Claude for a one-paragraph executive summary (last step only)
//
// Approval: POST /api/reconciliation/workflow/approve triggers a second Playwright
// pass that navigates to each clean entry and clicks Save.

import { chromium, type Page } from 'playwright';
import Anthropic from '@anthropic-ai/sdk';
import { getR365RowsInRange } from '../r365/store.js';
import { runScrapeAndStore } from '../r365/scraper.js';
import { RESTAURANTS, fetchOrders, fetchCashEntries } from '../toast/client.js';
import { dateToBusinessDate } from '../toast/ingest.js';

const R365_URL        = 'https://caobakerycafe.restaurant365.com';
const LEGACY_DSS_URL  = `${R365_URL}/react/sales-and-forecasting/legacy/DailySalesSummary`;
const DAILY_SALES_URL = `${R365_URL}/react/sales-and-forecasting/daily-sales`;
const USERNAME        = process.env.R365_USERNAME || 'Travis';
const PASSWORD        = process.env.R365_PASSWORD || 'Ireneis110%sexy';

// Known location name normalization (mirrors scraper.ts)
const LOCATION_MAP: Record<string, string> = {
  'town and country tampa': 'Tampa',
  'fort lauderdale':        'Ft Lauderdale',
  'south beach':            'Miami Beach',
  'north miami beach':      'N Miami Beach',
  'nmb':                    'N Miami Beach',
  'quail roost':            'Quail Roost',
  'bird road':              'Bird Road',
  'coral way':              'Coral Way',
  'kendall':                'Kendall',
  'hallandale':             'Hallandale',
  'hollywood':              'Hollywood',
  'miramar':                'Miramar',
  'pinecrest':              'Pinecrest',
  'islamorada':             'Islamorada',
  'flagler':                'Flagler',
  'sunset':                 'Sunset',
  'galloway':               'Galloway',
};
function normalizeLocation(raw: string): string {
  return LOCATION_MAP[raw.trim().toLowerCase()] ?? raw.trim();
}

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ─── Types ────────────────────────────────────────────────────────────────────

export interface DSSEntry {
  location:        string;
  date:            string;          // YYYY-MM-DD
  r365NetSales:    number;
  toastNetSales:   number | null;   // read from Toast Sales Summary by browser
  netSalesMatch:   boolean | null;  // null = not yet checked
  depositEntered:  number | null;   // Expected Deposit (Receipt session) entered into R365
  toastNonCash:    number | null;   // Non-cash tender total from Toast (pre-tax adjusted)
  coherenceOk:     boolean | null;  // net ≈ deposit + non-cash when journal is balanced
  overShort:       number;
  totalDeposit:    number;
  debitTotal:      number | null;
  creditTotal:     number | null;
  journalBalanced: boolean | null;
  status:          DSSStatus;
  flags:           string[];
}

export type DSSStatus = 'clean' | 'net_mismatch' | 'journal_unbalanced' | 'cash_shortage' | 'needs_review';

export type WorkflowEvent =
  | { type: 'start';      message: string }
  | { type: 'progress';   message: string; step: number; total: number }
  | { type: 'check_line'; location: string; label: string; value: string; flag: 'ok' | 'warn' | 'info' }
  | { type: 'entry';      entry: DSSEntry }
  | { type: 'complete';   summary: WorkflowSummary }
  | { type: 'error';      message: string };

export interface WorkflowSummary {
  date:         string;
  entries:      DSSEntry[];
  clean:        number;
  needsReview:  number;
  aiSummary:    string;
  runAt:        string;
}

export interface JournalResult {
  balanced: boolean | null;
  debit:    number | null;
  credit:   number | null;
  error:    string | null;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getYesterdayISO(): string {
  const d = new Date(Date.now() - 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

/** YYYY-MM-DD → YYYYMMDD integer for Toast API */
function isoToBusinessDate(iso: string): number {
  const d = new Date(iso + 'T12:00:00Z');
  return dateToBusinessDate(d);
}

// ─── Login helper (shared between workflow and approve) ───────────────────────

export async function r365Login(page: Page): Promise<void> {
  await page.goto(R365_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('input[type="password"]', { timeout: 30000 });
  await page.fill('input[type="text"], input[type="email"]', USERNAME);
  await page.fill('input[type="password"]', PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForURL('**/react/**', { timeout: 60000 });
}

// ─── Autonomous browser loop ──────────────────────────────────────────────────
// Claude sees a screenshot of the current page and decides the next action.
// No hardcoded selectors — Claude reads the actual rendered DOM visually.

interface BrowserAction {
  action:      'click' | 'click_at' | 'dblclick_at' | 'triple_click_at' | 'js_click' | 'js_click_text' | 'press_key' | 'type_text' | 'fill' | 'wait' | 'scroll_down' | 'done' | 'fail';
  selector?:   string;   // Playwright locator string for click/fill/js_click
  x?:          number;   // Pixel x coordinate for click_at / dblclick_at
  y?:          number;   // Pixel y coordinate for click_at / dblclick_at
  key?:        string;   // Key to press (press_key only, e.g. "Enter", "Tab")
  text?:       string;   // Text to search for (js_click_text only)
  value?:      string;   // Text to type (fill only)
  wait_ms?:    number;   // Milliseconds (wait only)
  result?:     any;      // Extracted data returned by the agent (done only)
  reason?:     string;   // Failure message (fail only)
  description: string;   // Human-readable description of this action
}

const BROWSER_AGENT_SYSTEM = `You are an autonomous browser agent operating inside a Playwright-controlled Chromium browser.
You receive a screenshot (1440×900 pixels) of the current page and must output exactly ONE action to take next.

Rules:
- Output ONLY valid JSON — no markdown, no explanation, just the JSON object.
- The screenshot is 1440×900 pixels. Use pixel coordinates for click_at and dblclick_at.
- IMPORTANT: If the same action type fails repeatedly, switch to a DIFFERENT action type.
- Strategy for opening a row in a data grid:
    1. First try click_at on the Name/link text in the row
    2. If the row turns blue/selected but doesn't navigate, try dblclick_at at the same coordinates
    3. If still no navigation, try press_key "Enter" (many grids open selected row on Enter)
    4. If still stuck, try js_click_text with the location name to find and click the element by text
- Strategy for clicking a tab once the form is open:
    1. Use click_at at the tab's pixel coordinates
    2. Or use js_click_text with the tab label text

Action types:
  click          → Playwright locator click (may fail on Angular virtual-scroll components)
  click_at         → Direct mouse click at pixel coordinates x,y
  dblclick_at      → Double-click at pixel coordinates x,y — USE THIS if single click only selects (turns blue) but doesn't open
  triple_click_at  → Triple-click at pixel coordinates x,y — selects ALL existing text in an input field at that point
  js_click         → JavaScript document.querySelector(selector).click()
  js_click_text    → Find element by text content and click it: searches all elements for text match
  press_key        → Press a keyboard key (e.g. "Enter", "Tab", "Escape")
  type_text        → Type the given text into the currently-focused element via the keyboard (use after triple_click_at to replace a value)
  fill           → Type text into an input field
  wait           → Wait wait_ms milliseconds
  scroll_down    → Scroll the page down 500px
  done           → Task complete, return result object
  fail           → Task impossible, return reason

Response format:
{
  "action": "click" | "click_at" | "dblclick_at" | "js_click" | "js_click_text" | "press_key" | "fill" | "wait" | "scroll_down" | "done" | "fail",
  "selector": "CSS selector (click/js_click only)",
  "x": 720,
  "y": 350,
  "key": "Enter",
  "text": "exact text to search for (js_click_text only)",
  "value": "text to type (fill only)",
  "wait_ms": 2000,
  "result": { ... },
  "reason": "failure reason (fail only)",
  "description": "one sentence describing this action"
}`;

async function runAutonomousBrowserTask(
  page:     Page,
  task:     string,
  maxSteps: number = 15,
): Promise<{ success: boolean; result?: any; error?: string; steps: string[] }> {
  const steps: string[] = [];

  for (let i = 0; i < maxSteps; i++) {
    // Take a JPEG screenshot (smaller than PNG, sufficient for UI recognition)
    const screenshot = await page.screenshot({ type: 'jpeg', quality: 75 }).catch(async () => {
      await page.waitForTimeout(1000);
      return page.screenshot({ type: 'jpeg', quality: 75 });
    });

    const historyText = steps.length > 0
      ? `\nActions taken so far:\n${steps.map((s, n) => `${n + 1}. ${s}`).join('\n')}\n`
      : '';

    // Tool-use forces strict structured output — Claude MUST return a tool_use
    // block matching the schema. Replaces an earlier prefill attempt that
    // failed because sonnet-4-6 doesn't allow assistant-message prefill, and
    // replaces the original "system prompt asks for JSON" approach that
    // occasionally returned prose ("Looking at the screenshot, I see...")
    // instead of JSON. Observed live on Bird Road 04/22 approval step 2.
    let action: BrowserAction;
    try {
      const resp = await anthropic.messages.create({
        model:      'claude-sonnet-4-6',
        max_tokens: 800,
        system:     BROWSER_AGENT_SYSTEM,
        tool_choice: { type: 'tool', name: 'browser_action' } as any,
        tools: [{
          name: 'browser_action',
          description: 'Emit exactly one browser action to take based on the current screenshot.',
          input_schema: {
            type: 'object' as const,
            properties: {
              action:      { type: 'string', enum: ['click','click_at','dblclick_at','triple_click_at','js_click','js_click_text','press_key','type_text','fill','wait','scroll_down','done','fail'] },
              selector:    { type: 'string', description: 'CSS / Playwright locator (click and js_click only)' },
              x:           { type: 'number', description: 'Pixel x for click_at / dblclick_at' },
              y:           { type: 'number', description: 'Pixel y for click_at / dblclick_at' },
              key:         { type: 'string', description: 'Key to press (press_key only)' },
              text:        { type: 'string', description: 'Text to search for (js_click_text only)' },
              value:       { type: 'string', description: 'Text to type (fill only)' },
              wait_ms:     { type: 'number', description: 'Milliseconds (wait only)' },
              result:      { type: 'object', additionalProperties: true, description: 'Extracted data (done only)' },
              reason:      { type: 'string', description: 'Failure reason (fail only)' },
              description: { type: 'string', description: 'One sentence describing this action' },
            },
            required: ['action', 'description'],
          },
        }],
        messages: [{
          role:    'user',
          content: [
            {
              type:   'image',
              source: { type: 'base64', media_type: 'image/jpeg', data: screenshot.toString('base64') },
            },
            {
              type: 'text',
              text: `Task: ${task}${historyText}\nWhat is the next action?`,
            },
          ],
        }],
      });
      const toolBlock = resp.content.find((b: any) => b.type === 'tool_use') as any;
      if (!toolBlock) {
        const textBlock = resp.content.find((b: any) => b.type === 'text') as any;
        const text = textBlock?.text ?? '(no content)';
        console.error(`[browser-agent] No tool_use block on step ${steps.length + 1}. Got text: ${text.slice(0, 500)}`);
        return { success: false, error: `Claude did not call tool on step ${steps.length + 1}: ${text.slice(0, 200)}`, steps };
      }
      action = toolBlock.input as BrowserAction;
    } catch (err: any) {
      return { success: false, error: `Claude API error: ${err.message}`, steps };
    }

    steps.push(`${action.action}: ${action.description}`);
    console.log(`[browser-agent] step ${i + 1}: ${action.action} — ${action.description}`);

    switch (action.action) {
      case 'done':
        return { success: true, result: action.result, steps };

      case 'fail':
        return { success: false, error: action.reason || 'Agent reported failure', steps };

      case 'click':
        if (!action.selector) { steps.push('  → missing selector'); break; }
        try {
          await page.locator(action.selector).first().click({ timeout: 8000 });
          await page.waitForTimeout(1500);
        } catch (err: any) {
          steps.push(`  → click failed: ${err.message.split('\n')[0]}`);
        }
        break;

      case 'click_at': {
        const x = Number(action.x), y = Number(action.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) { steps.push('  → missing/invalid x/y coordinates'); break; }
        try {
          await page.mouse.click(x, y);
          await page.waitForTimeout(1500);
        } catch (err: any) {
          steps.push(`  → click_at failed: ${err.message.split('\n')[0]}`);
        }
        break;
      }

      case 'dblclick_at': {
        const x = Number(action.x), y = Number(action.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) { steps.push('  → missing/invalid x/y coordinates'); break; }
        try {
          await page.mouse.dblclick(x, y);
          await page.waitForTimeout(2000);
        } catch (err: any) {
          steps.push(`  → dblclick_at failed: ${err.message.split('\n')[0]}`);
        }
        break;
      }

      case 'triple_click_at': {
        const x = Number(action.x), y = Number(action.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) { steps.push('  → missing/invalid x/y coordinates'); break; }
        try {
          await page.mouse.click(x, y, { clickCount: 3 });
          await page.waitForTimeout(300);
        } catch (err: any) {
          steps.push(`  → triple_click_at failed: ${err.message.split('\n')[0]}`);
        }
        break;
      }

      case 'type_text': {
        const text = action.text ?? action.value;
        if (text == null) { steps.push('  → missing text'); break; }
        try {
          await page.keyboard.type(String(text));
          await page.waitForTimeout(300);
        } catch (err: any) {
          steps.push(`  → type_text failed: ${err.message.split('\n')[0]}`);
        }
        break;
      }

      case 'js_click':
        if (!action.selector) { steps.push('  → missing selector'); break; }
        try {
          await page.evaluate((sel) => {
            const el = document.querySelector(sel);
            if (el) (el as HTMLElement).click();
            else throw new Error(`Element not found: ${sel}`);
          }, action.selector);
          await page.waitForTimeout(1500);
        } catch (err: any) {
          steps.push(`  → js_click failed: ${err.message.split('\n')[0]}`);
        }
        break;

      case 'js_click_text':
        if (!action.text) { steps.push('  → missing text'); break; }
        try {
          const clicked = await page.evaluate((searchText) => {
            const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
            let node: Element | null;
            while ((node = walker.nextNode() as Element)) {
              if (node.children.length === 0 && node.textContent?.trim() === searchText) {
                (node as HTMLElement).click();
                return true;
              }
            }
            // Fallback: partial match on any interactive-ish element
            const all = Array.from(document.querySelectorAll('a, button, [role="row"], [role="gridcell"], td, li, span, div'));
            const match = all.find(el => el.textContent?.trim().includes(searchText));
            if (match) { (match as HTMLElement).click(); return true; }
            return false;
          }, action.text);
          if (!clicked) steps.push(`  → js_click_text: no element found for "${action.text}"`);
          else await page.waitForTimeout(1500);
        } catch (err: any) {
          steps.push(`  → js_click_text failed: ${err.message.split('\n')[0]}`);
        }
        break;

      case 'press_key':
        if (!action.key) { steps.push('  → missing key'); break; }
        try {
          await page.keyboard.press(action.key);
          await page.waitForTimeout(1500);
        } catch (err: any) {
          steps.push(`  → press_key failed: ${err.message.split('\n')[0]}`);
        }
        break;

      case 'fill':
        if (!action.selector) { steps.push('  → missing selector'); break; }
        try {
          await page.locator(action.selector).first().fill(action.value || '', { timeout: 5000 });
          await page.waitForTimeout(500);
        } catch (err: any) {
          steps.push(`  → fill failed: ${err.message.split('\n')[0]}`);
        }
        break;

      case 'wait':
        await page.waitForTimeout(action.wait_ms ?? 2000);
        break;

      case 'scroll_down':
        await page.evaluate(() => window.scrollBy(0, 500));
        await page.waitForTimeout(600);
        break;

      default:
        steps.push('  → unknown action, waiting');
        await page.waitForTimeout(1000);
    }
  }

  return { success: false, error: `Max steps (${maxSteps}) reached`, steps };
}

// ─── Intercept R365 API to get form GUIDs ────────────────────────────────────
// The DSS list table is rendered in shadow DOM / iframe and can't be clicked.
// Instead we intercept the API response that loads the list data — it contains
// the record GUIDs — and navigate directly to each form URL.

export async function getDSSFormUrls(
  page:       Page,
  targetDate: string,           // YYYY-MM-DD
): Promise<Map<string, string>> {
  const guidMap = new Map<string, string>();
  const uuidRe  = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
  const uuidFullRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function extractFromBody(body: any, sourceLabel: string) {
    const candidates: any[] = [
      body?.Result?.records, body?.Result?.data, body?.Result?.items,
      body?.result?.records, body?.result?.data,
      body?.value, body?.data, body?.items, body?.results, body?.records,
      Array.isArray(body) ? body : null,
      ...(Array.isArray(body?.Result) ? [body.Result] : []),
    ].filter(Array.isArray) as any[][];

    for (const items of candidates) {
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        // Scan ALL string values — field names vary across endpoints
        const uuidVals: string[] = Object.values(item)
          .filter((v): v is string => typeof v === 'string' && uuidFullRe.test(v));
        if (uuidVals.length === 0) continue;
        const id = uuidVals[0];
        const rawDate = String(
          item.date ?? item.Date ?? item.businessDate ?? item.BusinessDate ??
          item.periodDate ?? item.salesDate ?? item.PeriodDate ?? ''
        );
        const targetFlat = targetDate.replace(/-/g, '');
        // R365 returns dates as US format "M/D/YYYY h:mm:ss AM" — build that to match
        const [yr, mo, dy] = targetDate.split('-');
        const usDate = `${parseInt(mo)}/${parseInt(dy)}/${yr}`;   // e.g. "4/15/2026"
        // Also check the Name field which is "Location Day, M/D/YYYY"
        const nameField = String(item.Name ?? item.name ?? '');
        const dateOk = !rawDate ||
          rawDate.includes(targetFlat) ||
          rawDate.startsWith(targetDate) ||
          rawDate.includes(usDate) ||
          nameField.includes(usDate);
        if (!dateOk) continue;
        const rawLoc = String(
          item.location ?? item.Location ?? item.locationName ?? item.LocationName ??
          item.storeName ?? item.StoreName ?? ''
        );
        // Prefer Location field; if empty, extract from Name ("Miramar Wednesday, 4/15/2026")
        const resolvedLoc = rawLoc || nameField.replace(/\s+(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday).*$/, '').trim();
        if (!resolvedLoc || resolvedLoc === 'undefined') continue;
        const loc = normalizeLocation(resolvedLoc);
        if (loc && !guidMap.has(loc)) {
          guidMap.set(loc, `${R365_URL}/#/form/DailySalesSummaryForm/${id}`);
          console.log(`[dss-workflow] Found ${loc}: ${id} (${sourceLabel})`);
        }
      }
    }
  }

  // ── Strategy 1: page.route() intercept on GridSourceRequest ──────────────
  // Uses route interception — guaranteed to see the body before page JS does.
  // See fetchDSSStatusMap below for the same defensive pattern: route.fulfill
  // and route.continue both throw "Route is already handled!" if the same
  // route is double-invoked (which happens when the same page runs many
  // preview→commit pairs back-to-back). Tolerate already-handled routes;
  // the captured body is what we actually need.
  let gridBodies: string[] = [];
  const gridRouteHandler = async (route: any) => {
    let captured: string | null = null;
    try {
      const resp = await route.fetch();
      const text: string = await resp.text();
      captured = text;
      const uuids = [...new Set(text.match(uuidRe) || [])];
      console.log(`[r365-grid] status=${resp.status()} len=${text.length} uuids=${uuids.length} preview=${text.slice(0, 500).replace(/\s+/g, ' ')}`);
      try {
        await route.fulfill({ response: resp });
      } catch {
        // Route already handled by a concurrent / stale invocation. Body captured.
      }
    } catch (e: any) {
      console.log(`[r365-grid-err] ${e.message}`);
      try { await route.continue(); } catch { /* already handled */ }
    }
    if (captured !== null) gridBodies.push(captured);
  };
  await page.route('**/ServiceStack/GridSourceRequest', gridRouteHandler);

  // Log all non-static requests
  const reqListener = (req: any) => {
    const url: string = req.url();
    if (/\.(js|css|png|svg|woff|ico|gif)(\?|$)/.test(url)) return;
    console.log(`[r365-req] ${req.method()} ${url.replace(/^https?:\/\/[^/]+/, '').slice(0, 120)}`);
  };
  page.on('request', reqListener);

  try {
    // Set up response waiter BEFORE navigation so we don't miss a fast GridSourceRequest
    const gridResponsePromise = page.waitForResponse(
      (resp: any) => resp.url().includes('GridSourceRequest'),
      { timeout: 20_000 },
    ).catch(() => null); // resolves null on timeout — we'll fall through to Strategy 2

    await page.goto(LEGACY_DSS_URL, { waitUntil: 'commit', timeout: 60_000 });

    // Wait for GridSourceRequest to complete (up to 20s) instead of a fixed 8s cut-off.
    // The iframe + grid can take 8-12s to load from Cloud Run — the old timeout was too tight.
    await gridResponsePromise;
    await page.waitForTimeout(500); // small buffer for the route handler to finish

    await page.unroute('**/ServiceStack/GridSourceRequest', gridRouteHandler);

    // Parse captured grid bodies for GUIDs
    for (const text of gridBodies) {
      try { extractFromBody(JSON.parse(text), 'GridSourceRequest'); } catch {}
    }
    console.log(`[dss-workflow] Strategy1: gridBodies=${gridBodies.length} guidMap=${guidMap.size}`);

    // ── Strategy 2: Kendo Grid jQuery + full field dump (iframe) ─────────────
    if (guidMap.size === 0) {
      const allFrames = page.frames();
      const iframeFrames = allFrames.filter(f =>
        f.url().includes('DailySalesSummaries') || f.url().includes('DailySalesSummaryForm')
      );
      console.log(`[dss-workflow] frames: total=${allFrames.length} dss=${iframeFrames.length} urls=${iframeFrames.map(f => f.url().replace(/^https?:\/\/[^/]+/, '').slice(0, 80)).join(' | ')}`);

      for (const frame of iframeFrames) {
        const result = await frame.evaluate((targetDate: string) => {
          const uuidFullRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
          const rows: Array<{ loc: string; guid: string }> = [];
          let diagnostics = '';

          try {
            const jq = (window as any).$ || (window as any).jQuery;
            if (!jq) { diagnostics += 'no-jquery '; }
            if (jq) {
              const gridEl = jq('.k-grid');
              diagnostics += `k-grid-count=${gridEl.length} `;
              const grid = gridEl.first().data('kendoGrid');
              diagnostics += `kendoGrid=${!!grid} `;
              if (grid?.dataSource) {
                const data = grid.dataSource.data();
                diagnostics += `rows=${data.length} `;
                if (data.length > 0) {
                  const first = data[0].toJSON ? data[0].toJSON() : data[0];
                  diagnostics += `fields=${Object.keys(first).join(',')} `;
                  // Log first row values to see what we have
                  diagnostics += `vals=${JSON.stringify(first).slice(0, 400)} `;
                }
                // Build US date string from targetDate "YYYY-MM-DD" → "M/D/YYYY"
                const [tyr, tmo, tdy] = targetDate.split('-');
                const usDate = `${parseInt(tmo)}/${parseInt(tdy)}/${tyr}`;
                for (const item of data) {
                  const raw = item.toJSON ? item.toJSON() : item;
                  const loc = String(raw.Location ?? raw.location ?? '');
                  const guid = (Object.values(raw) as any[])
                    .find((v): v is string => typeof v === 'string' && uuidFullRe.test(v));
                  // Name field: "Miramar Wednesday, 4/15/2026" — reliable date indicator
                  const name = String(raw.Name ?? raw.name ?? '');
                  // Date field in Kendo is ISO (may be off by 1 day due to TZ) — use Name instead
                  const dateMatch = name.includes(usDate) || name.includes(targetDate);
                  if (loc && guid && dateMatch) {
                    rows.push({ loc, guid });
                  }
                }
              }
            }
          } catch (e: any) { diagnostics += `kendo-err:${e.message} `; }

          // Also scan tr[data-uid] in case Kendo uses UIDs as row GUIDs
          try {
            for (const tr of Array.from(document.querySelectorAll('tr[data-uid]'))) {
              const uid = tr.getAttribute('data-uid') || '';
              if (uuidFullRe.test(uid)) {
                const loc = (tr.querySelector('td') as HTMLElement | null)?.textContent?.trim() || '';
                if (loc) rows.push({ loc, guid: uid });
              }
            }
          } catch {}

          return { rows, diagnostics: diagnostics.trim() };
        }, targetDate).catch((e: any) => ({ rows: [] as Array<{loc:string;guid:string}>, diagnostics: `eval-err:${e.message}` }));

        console.log(`[dss-workflow] iframe diag: ${result.diagnostics}`);
        console.log(`[dss-workflow] iframe rows: ${result.rows.length}`);
        for (const { loc, guid } of result.rows) {
          const norm = normalizeLocation(loc);
          if (norm && !guidMap.has(norm)) {
            guidMap.set(norm, `${R365_URL}/#/form/DailySalesSummaryForm/${guid}`);
            console.log(`[dss-workflow] iframe → ${norm}: ${guid}`);
          }
        }
      }
    }

    // ── Strategy 3: click-navigate — dblclick each Kendo row, read URL hash ──
    // This is the most reliable fallback: whatever R365 does on dblclick will
    // navigate the parent hash to the form URL, and we capture it.
    if (guidMap.size === 0) {
      const iframeFrame = page.frames().find(f => f.url().includes('DailySalesSummariesGrid.html') || f.url().includes('DailySalesSummariesIframe'));
      console.log(`[dss-workflow] click-nav: iframeFrame=${!!iframeFrame}`);

      if (iframeFrame) {
        // First: dump first row HTML to understand structure
        const html = await iframeFrame.evaluate(() => {
          const row = document.querySelector('tr.k-master-row, tr[data-uid], tr:not(.k-grouping-row):not(.k-header):not(.k-footer)');
          return row ? row.outerHTML.slice(0, 500) : 'no-row';
        }).catch(() => 'eval-err');
        console.log(`[dss-workflow] first-row-html: ${html}`);

        const rowCount = await iframeFrame.evaluate(() =>
          document.querySelectorAll('tr.k-master-row, tr[data-uid], tbody tr').length
        ).catch(() => 0);
        console.log(`[dss-workflow] click-nav rowCount=${rowCount}`);

        for (let i = 0; i < Math.min(rowCount, 20); i++) {
          const prevHash = await page.evaluate(() => window.location.hash).catch(() => '');

          // Single-click to select, then double-click to open
          await iframeFrame.evaluate((idx: number) => {
            const rows = Array.from(document.querySelectorAll('tr.k-master-row, tr[data-uid], tbody tr:not(.k-header)'));
            const row = rows[idx] as HTMLElement | undefined;
            if (!row) return;
            row.dispatchEvent(new MouseEvent('click',   { bubbles: true, cancelable: true }));
            row.dispatchEvent(new MouseEvent('dblclick',{ bubbles: true, cancelable: true }));
          }, i).catch(() => {});

          await page.waitForTimeout(2500);
          const hash = await page.evaluate(() => window.location.hash).catch(() => '');
          const m = hash.match(/DailySalesSummaryForm\/([0-9a-f-]{36})/i);
          console.log(`[dss-workflow] click-nav row${i}: prevHash=${prevHash.slice(-40)} hash=${hash.slice(-40)}`);
          if (m && hash !== prevHash) {
            const guid = m[1];
            // Read location from the form page
            const title = await page.locator('h1, [class*="form-title"], [class*="title"], .page-title').first().textContent().catch(() => '') ?? '';
            // Also look for location in the header breadcrumb / subtitle
            const subtitle = await page.locator('[class*="subtitle"], [class*="sub-title"], [class*="header"] span').first().textContent().catch(() => '') ?? '';
            const combined = `${title} ${subtitle}`;
            const loc = Object.values(LOCATION_MAP)
              .find(l => combined.toLowerCase().includes(l.toLowerCase())) ?? '';
            console.log(`[dss-workflow] click-nav guid=${guid} title="${combined.slice(0,80)}" loc=${loc}`);
            if (loc && !guidMap.has(loc)) {
              guidMap.set(loc, `${R365_URL}/#/form/DailySalesSummaryForm/${guid}`);
              console.log(`[dss-workflow] click-nav → ${loc}: ${guid}`);
            }
            // Navigate back to list
            await page.goto(LEGACY_DSS_URL, { waitUntil: 'commit', timeout: 30_000 });
            await page.waitForTimeout(5_000);
          }
        }
      }
    }
  } finally {
    page.off('request', reqListener);
    await page.unroute('**/ServiceStack/GridSourceRequest', gridRouteHandler).catch(() => {});
  }

  console.log(`[dss-workflow] getDSSFormUrls done: ${guidMap.size} URLs found`);
  return guidMap;
}

// ─── Playwright: Journal Entry check ─────────────────────────────────────────

async function checkAllJournalEntries(
  page:      Page,
  locations: string[],
  date:      string,
): Promise<Map<string, JournalResult>> {
  const results = new Map<string, JournalResult>();

  // Intercept API to get direct form URLs — avoids clicking unclickable shadow-DOM grid rows
  const formUrls = await getDSSFormUrls(page, date);

  for (const location of locations) {
    const formUrl = formUrls.get(location);

    if (formUrl) {
      // Navigate directly to the form — no clicking required
      console.log(`[dss-workflow] Navigating directly to form for ${location}`);
      await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
      await page.waitForTimeout(3000);
    } else {
      // Fallback: navigate to list and hope the agent can click the row
      console.log(`[dss-workflow] No direct URL for ${location}, using click fallback`);
      await page.goto(LEGACY_DSS_URL, { waitUntil: 'commit', timeout: 60000 });
      await page.waitForTimeout(3000);
    }

    const task = formUrl
      ? `You are on the R365 Daily Sales Summary form for ${location} (${date}). ` +
        `You should see a tab bar near the top with: Totals | Deposit | Comments & Tags | Exceptions | Paid Out | Labor | Journal Entry. ` +
        `Click the "Journal Entry" tab. ` +
        `Read the total Debit and total Credit amounts from the journal table. ` +
        `Return done with result: { "debit": <number>, "credit": <number> }. ` +
        `The tabs are at the TOP — do not scroll. Click "Journal Entry" immediately.`
      : `You are on the R365 Daily Sales Summary list page. ` +
        `Find the row for location "${location}" with date ${date} and click the location name cell to open the form. ` +
        `The URL changes to "#/form/DailySalesSummaryForm/..." when open. ` +
        `Once open, click the "Journal Entry" tab (tabs: Totals | Deposit | Comments & Tags | Exceptions | Paid Out | Labor | Journal Entry). ` +
        `Return done with result: { "debit": <number>, "credit": <number> }. ` +
        `If row click only selects (turns blue), try dblclick_at or press_key "Enter".`;

    const outcome = await runAutonomousBrowserTask(page, task, formUrl ? 10 : 20);

    if (outcome.success && outcome.result?.debit != null && outcome.result?.credit != null) {
      const debit  = Number(outcome.result.debit);
      const credit = Number(outcome.result.credit);
      results.set(location, {
        balanced: Math.abs(debit - credit) < 0.02,
        debit,
        credit,
        error: null,
      });
    } else {
      results.set(location, {
        balanced: null,
        debit:    null,
        credit:   null,
        error:    outcome.error || 'Journal check incomplete',
      });
    }

    console.log(`[dss-workflow] Journal check ${location}: ${JSON.stringify(results.get(location))}`);
    console.log(`[dss-workflow] Steps: ${outcome.steps.join(' | ')}`);
  }

  return results;
}

// ─── Verify approval landed in R365 (chain-of-custody integrity check) ──────
// The vision agent can mistakenly return done after clicking the dropdown
// trigger instead of the menu item — our audit log would say `saved` while
// R365 still shows `Unapproved`. To prevent that lie, we re-fetch the DSS
// grid after each approval and read the row's ApprovalStatus directly. If
// the grid disagrees with the agent, the location moves to `failed`.
export type DSSGridRow = {
  approvalStatus: string;
  totalDeposit:   number;
  overShort:      number;
};

export async function fetchDSSStatusMap(
  page: Page,
  date: string,
): Promise<Map<string, DSSGridRow>> {
  const result = new Map<string, DSSGridRow>();
  const [tyr, tmo, tdy] = date.split('-');
  const usDate = `${parseInt(tmo)}/${parseInt(tdy)}/${tyr}`;

  const gridBodies: string[] = [];
  // Route handler races: when the same `page` runs multiple grid scrapes
  // back-to-back (preview→commit pairs), in-flight requests can fire AFTER
  // unroute but with stale Route objects, double-invoking the handler. Or
  // route.fulfill() after route.fetch() can fail if Playwright already
  // marked the route handled. Either path used to call route.continue() in
  // the catch unconditionally, which then ALSO throws "Route is already
  // handled!" — crashing the whole bulk run (seen during 4/20 commit).
  // Fix: handle the two failure modes separately and tolerate
  // already-handled routes by absorbing the secondary error. We've already
  // captured the response body in the success path, which is what we
  // actually need for the grid scrape.
  const gridRouteHandler = async (route: any) => {
    let captured: string | null = null;
    try {
      const resp = await route.fetch();
      const text: string = await resp.text();
      captured = text;
      try {
        await route.fulfill({ response: resp });
      } catch {
        // Route already handled by a concurrent / stale invocation.
        // The body is captured; nothing else to do.
      }
    } catch {
      // route.fetch() itself failed (network or already-handled). Try to
      // pass the request through, but tolerate already-handled routes.
      try { await route.continue(); } catch { /* already handled */ }
    }
    if (captured !== null) gridBodies.push(captured);
  };
  await page.route('**/ServiceStack/GridSourceRequest', gridRouteHandler);

  try {
    const gridResponsePromise = page.waitForResponse(
      (resp: any) => resp.url().includes('GridSourceRequest'),
      { timeout: 20_000 },
    ).catch(() => null);
    await page.goto(LEGACY_DSS_URL, { waitUntil: 'commit', timeout: 60_000 });
    await gridResponsePromise;
    await page.waitForTimeout(500);
  } finally {
    await page.unroute('**/ServiceStack/GridSourceRequest', gridRouteHandler).catch(() => {});
  }

  for (const text of gridBodies) {
    let parsed: any;
    try { parsed = JSON.parse(text); } catch { continue; }
    const rows = Array.isArray(parsed) ? parsed
               : Array.isArray(parsed?.results) ? parsed.results
               : Array.isArray(parsed?.Results) ? parsed.Results
               : [];
    for (const r of rows) {
      const rawLoc = String(r.Location ?? r.location ?? '');
      const name   = String(r.Name ?? r.name ?? '');
      const dateField = String(r.Date ?? r.date ?? '');
      const matchesDate = dateField.includes(usDate) || name.includes(usDate);
      if (!matchesDate) continue;
      const loc = normalizeLocation(rawLoc || name.replace(/\s+(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday).*$/, '').trim());
      if (!loc) continue;
      result.set(loc, {
        approvalStatus: String(r.ApprovalStatus ?? r.approvalStatus ?? 'unknown'),
        totalDeposit:   Number(r.TotalDeposit ?? r.totalDeposit ?? 0),
        overShort:      Number(r.OverShort    ?? r.overShort    ?? 0),
      });
    }
  }
  return result;
}

// ─── One-off: capture R365's Approve API call ───────────────────────────────
// Drives Playwright to log in, navigate to a single DSS form, capture every
// XHR, then trigger Approve via a deterministic DOM lookup (no vision agent).
// Goal: discover the actual HTTP endpoint R365 hits when "Approve" is clicked,
// so we can replace the brittle vision-driven approval with a direct API call.
// Writes all observations to /tmp/r365-approve-capture.log.
export async function captureApproveAPI(
  date:     string,
  location: string,
  deposit:  number,
): Promise<{ requests: any[]; clickResult: string; logPath: string }> {
  const fs = await import('fs');
  const logPath = '/tmp/r365-approve-capture.log';
  const lines: string[] = [];
  const requests: any[] = [];

  const log = (s: string) => { console.log(`[capture] ${s}`); lines.push(`[${new Date().toISOString()}] ${s}`); };

  log(`=== START capture: ${location} ${date} deposit=${deposit} ===`);

  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
  });
  const context = await browser.newContext({
    viewport:  { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();

  let clickResult = 'not-attempted';

  try {
    await r365Login(page);
    log('logged in');

    const formUrls = await getDSSFormUrls(page, date);
    const formUrl  = formUrls.get(location);
    if (!formUrl) {
      log(`ERROR: no form URL for ${location} on ${date}`);
      throw new Error(`No form URL for ${location} on ${date}`);
    }
    log(`form URL: ${formUrl}`);

    // Comprehensive request logger — capture EVERYTHING that isn't a static asset
    page.on('request', (req: any) => {
      const url    = req.url();
      const method = req.method();
      if (/\.(js|css|png|svg|woff|woff2|ico|gif|jpg|jpeg|map)(\?|$)/.test(url)) return;
      if (url.startsWith('data:') || url.startsWith('blob:')) return;
      const headers  = req.headers();
      const postData = req.postData();
      const entry = { phase: 'request', method, url, headers, postData };
      requests.push(entry);
      log(`REQ ${method} ${url.replace(R365_URL, '')} ${postData ? `body=${postData.slice(0, 400)}` : ''}`);
    });
    page.on('response', async (resp: any) => {
      const url = resp.url();
      if (/\.(js|css|png|svg|woff|woff2|ico|gif|jpg|jpeg|map)(\?|$)/.test(url)) return;
      if (url.startsWith('data:') || url.startsWith('blob:')) return;
      const status = resp.status();
      const ct     = resp.headers()['content-type'] || '';
      let bodyPreview = '';
      if (status >= 200 && status < 400 && /json|text/.test(ct)) {
        try { bodyPreview = (await resp.text()).slice(0, 400).replace(/\s+/g, ' '); } catch {}
      }
      log(`RES ${status} ${url.replace(R365_URL, '')} ct="${ct}" body="${bodyPreview}"`);
    });

    log(`navigating to form…`);
    await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
    await page.waitForTimeout(5000);
    log(`form loaded — frames: ${page.frames().length}`);

    // Walk into the iframe and try to find the Approve button via DOM.
    // R365 puts the form inside an iframe; we have to dig in.
    const frames = page.frames();
    let approveFound = false;
    for (const frame of frames) {
      const url = frame.url();
      if (!/DailySalesSummary/i.test(url)) continue;
      log(`probing frame: ${url.replace(R365_URL, '').slice(0, 100)}`);
      try {
        // Dump every approve-ish element with its ng-click attribute so we
        // can find the Angular handler — that's the function name we'd need
        // to call directly if real clicks don't fire the XHR either.
        const probe = await frame.evaluate(() => {
          const all = Array.from(document.querySelectorAll('button, a, [role="button"], li'));
          return all
            .filter(el => /approv/i.test((el as HTMLElement).innerText || el.textContent || ''))
            .map(el => ({
              tag: el.tagName,
              text: (((el as HTMLElement).innerText || el.textContent || '').trim()).slice(0, 80),
              id: el.id || '',
              cls: (el.className || '').toString().slice(0, 80),
              ngClick: el.getAttribute('ng-click') || '',
              dataToggle: el.getAttribute('data-toggle') || '',
              outerHTML: el.outerHTML.slice(0, 300),
            }));
        });
        log(`approve-ish elements: ${JSON.stringify(probe, null, 2)}`);

        if (probe.length > 0) {
          approveFound = true;

          // STRATEGY 1: real Playwright clicks via data-testid (rock-stable selectors).
          // R365's Angular template puts data-testid="approveMenu" on the dropdown LI
          // and data-testid="approveMenuItem" on the "Approve" sub-menu LI. Real
          // mouse events fire Bootstrap dropdown handlers + Angular ng-click cleanly.
          try {
            log(`STRATEGY 1: real-mouse click on [data-testid="approveMenu"]`);
            const trigger = frame.locator('[data-testid="approveMenu"] a.dropdown-toggle').first();
            await trigger.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
            await trigger.click({ timeout: 5000 });
            log(`trigger real-click ok`);
            await page.waitForTimeout(1500);

            log(`STRATEGY 1: real-mouse click on [data-testid="approveMenuItem"]`);
            const menuItem = frame.locator('[data-testid="approveMenuItem"]').first();
            await menuItem.click({ timeout: 5000 });
            log(`menu-item real-click ok`);
            clickResult = 'strategy-1-real-clicks-ok';
          } catch (clickErr: any) {
            log(`STRATEGY 1 failed: ${clickErr.message.split('\n')[0]}`);

            // STRATEGY 2: invoke the LI's ng-click="subMenu.handler()" via Angular scope.
            log(`STRATEGY 2: invoke ng-click on [data-testid="approveMenuItem"] via Angular scope`);
            const ngResult = await frame.evaluate(() => {
              const ng = (window as any).angular;
              if (!ng) return 'no-angular';
              const li = document.querySelector('[data-testid="approveMenuItem"]') as HTMLElement | null;
              if (!li) return 'no-approveMenuItem-li';
              const handler = li.getAttribute('ng-click') || '';
              try {
                const scope = ng.element(li).scope();
                if (!scope) return `scope-missing handler="${handler}"`;
                scope.$apply(handler);
                return `invoked: ${handler}`;
              } catch (e: any) {
                return `apply-error: ${e.message} handler="${handler}"`;
              }
            });
            log(`ng-click invoke result: ${ngResult}`);
            clickResult = `strategy-2: ${ngResult}`;
          }

          await page.waitForTimeout(10000); // give R365 plenty of time to fire the Approve XHR
          break;
        }
      } catch (e: any) {
        log(`frame probe error: ${e.message}`);
      }
    }

    if (!approveFound) {
      log('NO approve button found in any frame — dumping top-level button list');
      const topBtns = await page.evaluate(() => {
        return Array.from(document.querySelectorAll('button, a, [role="button"]'))
          .map(el => ({
            tag: el.tagName,
            text: (el as HTMLElement).innerText?.slice(0, 50) || '',
            cls: (el.className || '').toString().slice(0, 60),
          }))
          .filter(b => b.text)
          .slice(0, 50);
      });
      log(`top-level buttons: ${JSON.stringify(topBtns).slice(0, 1000)}`);
      clickResult = 'no-button-found';
    }

    log('=== END capture ===');
  } finally {
    await browser.close();
    fs.writeFileSync(logPath, lines.join('\n'));
    fs.writeFileSync('/tmp/r365-approve-requests.json', JSON.stringify(requests, null, 2));
  }

  return { requests, clickResult, logPath };
}

// ─── Probe: dump deposit-relevant fields from each location's form GET ──────
// Goal: find out whether depositEditable is "0" inherent to a store, or only
// after that store's DSS row has been Approved. Hits the R365 model API
// directly — no UI interaction.
export async function probeDepositEditable(
  date:      string,
  locations: string[],
): Promise<Record<string, any>> {
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
  });
  const context = await browser.newContext({
    viewport:  { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();
  const out: Record<string, any> = {};

  try {
    await r365Login(page);
    const formUrls = await getDSSFormUrls(page, date);

    for (const loc of locations) {
      const formUrl = formUrls.get(loc);
      if (!formUrl) { out[loc] = { error: 'no formUrl' }; continue; }
      const formId = formUrl.split('/').pop()!;
      try {
        await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
        await page.waitForTimeout(3000);
        const frame = page.frames().find(f => /DailySalesSummary/i.test(f.url()));
        if (!frame) { out[loc] = { error: 'no iframe' }; continue; }
        const json = await frame.evaluate(async (id) => {
          const r = await fetch(`/ServiceStack/DailySalesSummaries/${id}`, {
            credentials: 'include',
            headers: { Accept: 'application/json' },
          });
          if (!r.ok) return { __error: `HTTP ${r.status}` };
          return await r.json();
        }, formId);
        if ((json as any).__error) { out[loc] = { error: (json as any).__error }; continue; }
        const body = json as any;
        const validationMsg = body?.validation?.validationMessage;
        if (validationMsg) {
          out[loc] = { formId, error: `R365: ${validationMsg}` };
          continue;
        }
        const m = body.model || {};
        out[loc] = {
          formId,
          approvalStatus:    m.dm_ApprovalStatus,
          depositEditable:   m.depositEditable,
          dm_TotalDeposit:   m.dm_TotalDeposit,
          Deposit1:          m.Deposit1,
          dm_CashPayment:    m.dm_CashPaymentAmount,
          dm_OverShort:      m.dm_OverShort,
          transactionId:     body.transactionId,
        };
      } catch (e: any) {
        out[loc] = { error: e.message };
      }
    }
  } finally {
    await browser.close();
  }
  return out;
}

// ─── Probe: capture XHRs fired by R365's "Save and Close" button ────────────
// Goal: verify what R365's UI actually sends when the Save and Close button is
// clicked. Two scenarios:
//   - dryRun=true (no field changes): captures the no-op Save baseline
//   - dryRun=false + depositOverride: captures Save WITH a Deposit1 change so
//     we see what Angular computes/transforms before sending
// Returns the request log (URL, method, body) so we can byte-compare against
// what `saveDSSDeposits` would send.
export async function captureSaveAPI(
  date:            string,
  location:        string,
  depositOverride: number | null = null,
): Promise<any> {
  const fs = await import('fs');
  const logPath = '/tmp/r365-save-capture.log';
  const lines: string[] = [];
  const requests: any[] = [];

  const log = (s: string) => { console.log(`[save-cap] ${s}`); lines.push(`[${new Date().toISOString()}] ${s}`); };

  log(`=== CAPTURE SaveAndClose: ${location} ${date} depositOverride=${depositOverride ?? 'none'} ===`);

  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }});
  const page = await ctx.newPage();

  try {
    await r365Login(page);
    const formUrls = await getDSSFormUrls(page, date);
    const formUrl = formUrls.get(location);
    if (!formUrl) throw new Error('no formUrl');

    // Hook request/response logging BEFORE form navigation
    page.on('request', (req: any) => {
      const url = req.url();
      if (/\.(js|css|png|svg|woff|woff2|ico|gif|jpg|jpeg|map)(\?|$)/.test(url)) return;
      if (url.startsWith('data:') || url.startsWith('blob:')) return;
      const postData = req.postData();
      requests.push({ phase: 'req', method: req.method(), url, postData });
      log(`REQ ${req.method()} ${url.replace(R365_URL, '')} ${postData ? `body=${postData.slice(0, 600)}` : ''}`);
    });
    page.on('response', async (resp: any) => {
      const url = resp.url();
      if (/\.(js|css|png|svg|woff|woff2|ico|gif|jpg|jpeg|map)(\?|$)/.test(url)) return;
      if (url.startsWith('data:') || url.startsWith('blob:')) return;
      const status = resp.status();
      const ct = resp.headers()['content-type'] || '';
      let bodyPreview = '';
      if (status >= 200 && status < 400 && /json|text/.test(ct)) {
        try { bodyPreview = (await resp.text()).slice(0, 400).replace(/\s+/g, ' '); } catch {}
      }
      log(`RES ${status} ${url.replace(R365_URL, '')} ct="${ct}" body="${bodyPreview}"`);
    });

    log('navigating to form…');
    await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
    await page.waitForTimeout(8000);
    const frame = page.frames().find(f => /DailySalesSummary/i.test(f.url()));
    if (!frame) throw new Error('no iframe');

    // Wait for the saveAndCloseMenuItem to appear
    try {
      await frame.waitForSelector('[data-testid="saveAndCloseMenuItem"]', { timeout: 15_000 });
    } catch {}

    // Optionally apply a Deposit1 override via Angular scope (so R365 sees a "dirty" form)
    if (depositOverride !== null) {
      const setResult = await frame.evaluate((amount) => {
        const ng = (window as any).angular;
        if (!ng) return 'no-angular';
        // The scope holding model.Deposit1 is on the form's controller — find it.
        const el = document.querySelector('#deposit1') || document.querySelector('[data-testid="approveMenu"]') || document.body;
        if (!el) return 'no-scope-el';
        const scope = ng.element(el).scope();
        if (!scope?.model) return 'no-model-on-scope';
        const before = scope.model.Deposit1;
        scope.$apply(() => {
          scope.model.Deposit1 = amount;
        });
        return `before=${before} after=${scope.model.Deposit1}`;
      }, depositOverride);
      log(`set Deposit1 override → ${setResult}`);
      await page.waitForTimeout(800);
    }

    // Snapshot the request log length BEFORE the click so we know which XHRs were triggered by Save
    const reqCountBeforeClick = requests.length;
    log(`REQ_COUNT_BEFORE_CLICK=${reqCountBeforeClick}`);

    // Click Save and Close via Angular scope (matches the captureApproveAPI pattern)
    const clickResult = await frame.evaluate(() => {
      const ng = (window as any).angular;
      if (!ng) return 'no-angular';
      const li = document.querySelector('[data-testid="saveAndCloseMenuItem"]') as HTMLElement | null;
      if (!li) return 'no-saveAndCloseMenuItem-li';
      const scope = ng.element(li).scope();
      if (!scope) return 'no-scope';
      const handlerSrc = (typeof scope.subMenu?.handler === 'function') ? scope.subMenu.handler.toString().slice(0, 200) : 'no-handler';
      try {
        scope.$apply(() => scope.subMenu.handler());
        return `invoked: ${handlerSrc}`;
      } catch (e: any) { return `error: ${e.message}`; }
    });
    log(`CLICK_RESULT: ${clickResult}`);

    // Give R365 plenty of time to fire all XHRs
    await page.waitForTimeout(12000);

    // Identify Save-related requests fired AFTER the click
    const postClickReqs = requests.slice(reqCountBeforeClick).filter(r =>
      /\/SaveTransaction|\/DailySalesSummaries|\/GetTransaction/.test(r.url)
    );
    log(`POST_CLICK_REQUESTS:`);
    for (const r of postClickReqs) {
      log(`  ${r.method} ${r.url.replace(R365_URL, '')} body=${r.postData?.slice(0, 400) || '(none)'}`);
    }

    return { clickResult, postClickReqs, totalRequests: requests.length, logPath };
  } finally {
    await browser.close();
    fs.writeFileSync(logPath, lines.join('\n'));
    fs.writeFileSync('/tmp/r365-save-requests.json', JSON.stringify(requests, null, 2));
  }
}

// ─── Probe: inspect R365's Angular form logic (READ-ONLY, no writes) ───────
// Navigates to a healthy DSS form and dumps the Angular scope's Approve menu
// configuration: handler source, visibility predicate, sub-menu layout,
// pre-conditions. This lets us read R365's actual approval logic instead of
// reverse-engineering by trial-and-error against production rows.
export async function probeFormLogic(date: string, location: string): Promise<any> {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }});
  const page = await ctx.newPage();
  try {
    await r365Login(page);
    const formUrls = await getDSSFormUrls(page, date);
    const formUrl = formUrls.get(location);
    if (!formUrl) return { error: 'no formUrl' };

    await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
    // Wait longer + poll for the approve menu to render
    await page.waitForTimeout(8000);
    const frame = page.frames().find(f => /DailySalesSummary/i.test(f.url()));
    if (!frame) return { error: 'no iframe' };
    // Wait inside the frame for the menu element to appear
    try {
      await frame.waitForSelector('[data-testid="approveMenu"], [id="Approve"]', { timeout: 15_000 });
    } catch {}

    return await frame.evaluate(() => {
      const out: any = { stage: 'start', approveMenu: null, scope: null };

      // Find the Approve menu element — try several selectors
      const li = (document.querySelector('[data-testid="approveMenu"]')
              || document.querySelector('#Approve')
              || document.querySelector('[id="Approve"]')) as HTMLElement | null;
      if (!li) {
        out.stage = 'no-approveMenu-li';
        // dump all testids + ids that exist for diagnostics
        out.availableTestIds = Array.from(document.querySelectorAll('[data-testid]')).map(el => el.getAttribute('data-testid')).slice(0, 50);
        out.availableTopLevelIds = Array.from(document.querySelectorAll('[id]')).map(el => el.id).filter(id => id && id.length < 30).slice(0, 50);
        out.bodyHasMenu = document.body.innerHTML.includes('Approve');
        return out;
      }
      out.approveMenu = { tag: li.tagName, id: li.id, ngIf: li.getAttribute('ng-if'), html: li.outerHTML.slice(0, 800) };

      const ng = (window as any).angular;
      if (!ng) { out.stage = 'no-angular'; return out; }
      const scope = ng.element(li).scope();
      if (!scope) { out.stage = 'no-scope'; return out; }

      // Dump menu/handler structure
      out.menu = scope.menu ? {
        title: scope.menu.title,
        showMenuDropdown: scope.menu.showMenuDropdown,
        subMenus: (scope.menu.subMenus || []).map((sm: any, i: number) => ({
          index: i,
          title: sm.title,
          handlerSource: typeof sm.handler === 'function' ? sm.handler.toString().slice(0, 2500) : String(sm.handler),
          hasSubMenus: !!sm.subMenus,
        })),
      } : null;

      // Dump handlers helpers (visibility checks etc.)
      out.handlers = scope.handlers ? Object.keys(scope.handlers).reduce((acc: any, k: string) => {
        const v = scope.handlers[k];
        acc[k] = typeof v === 'function' ? v.toString().slice(0, 1500) : v;
        return acc;
      }, {}) : null;

      // Form-level state we can see
      out.formState = {
        modelApprovalStatus: scope.model?.dm_ApprovalStatus,
        modelApprovalStatusAlt: scope.model?.approvalStatus,
        depositEditable: scope.model?.depositEditable,
        transactionFlags: scope.transactionFlags,
        Deposit1: scope.model?.Deposit1,
      };

      // Find the Approve sub-menu LI specifically
      const apvLi = document.querySelector('[data-testid="approveMenuItem"]') as HTMLElement | null;
      if (apvLi) {
        const apvScope = ng.element(apvLi).scope();
        if (apvScope) {
          out.approveSubMenu = {
            title: apvScope.subMenu?.title,
            handlerSource: typeof apvScope.subMenu?.handler === 'function' ? apvScope.subMenu.handler.toString().slice(0, 3000) : String(apvScope.subMenu?.handler),
          };
        }
      }

      // Find the Save sub-menus too (Save + Save and Close)
      for (const testid of ['saveMenuItem', 'saveAndCloseMenuItem']) {
        const li = document.querySelector(`[data-testid="${testid}"]`) as HTMLElement | null;
        if (li) {
          const sc = ng.element(li).scope();
          if (sc?.subMenu) {
            (out[testid] = {
              testid,
              found: true,
              title: sc.subMenu.title,
              handlerSource: typeof sc.subMenu.handler === 'function' ? sc.subMenu.handler.toString().slice(0, 3000) : String(sc.subMenu.handler),
            });
          } else {
            out[testid] = { testid, found: true, scope: 'no subMenu in scope' };
          }
        } else {
          out[testid] = { testid, found: false };
        }
      }

      // Find Unapprove sub-menu (only present on Approved rows usually)
      const allMenuItems = Array.from(document.querySelectorAll('[data-testid$="MenuItem"]'));
      out.allMenuItemTestIds = allMenuItems.map(el => ({
        testid: el.getAttribute('data-testid'),
        text: ((el as HTMLElement).innerText || '').trim(),
      }));

      out.stage = 'done';
      return out;
    });
  } finally { await browser.close(); }
}

// ─── Probe: try to re-heal a broken DSS form by re-saving its transaction ───
// For Bird Road 04/22 specifically: the form GET returns "no transactions
// exist" but the grid still shows it as Approved with the correct values.
// Theory: the transaction still exists server-side, only the form ↔ journal
// link is broken. If we GetTransaction by the historical txId and then
// SaveTransaction (action="Save", no status change), R365 may re-establish
// the link.
// READ-ONLY first: this probe only attempts SaveTransaction if `dryRun=false`.
export async function probeRehealForm(
  date:        string,
  location:    string,
  knownTxId:   string,
  dryRun:      boolean = true,
): Promise<any> {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }});
  const page = await ctx.newPage();
  try {
    await r365Login(page);
    const formUrls = await getDSSFormUrls(page, date);
    const formUrl = formUrls.get(location);
    if (!formUrl) return { error: 'no formUrl' };
    const formId = formUrl.split('/').pop()!;

    // Navigate to the form (any form — we just need a frame with R365 auth)
    await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
    await page.waitForTimeout(3000);
    const frame = page.frames().find(f => /DailySalesSummary/i.test(f.url()));
    if (!frame) return { error: 'no iframe' };

    // Step A: try GetTransaction by historical txId
    const tx = await frame.evaluate(async (txId) => {
      const r = await fetch(`/ServiceStack/GetTransaction`, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ transactionId: txId, transactionType: 0 }),
      });
      const text = await r.text();
      let parsed: any = null;
      try { parsed = JSON.parse(text); } catch {}
      return { status: r.status, ok: r.ok, transactionId: parsed?.transactionId, approvalStatus: parsed?.approvalStatus, amount: parsed?.amount, raw: text.slice(0, 600) };
    }, knownTxId);

    // Step B: try GetTransactionDetails
    const det = await frame.evaluate(async (txId) => {
      const r = await fetch(`/ServiceStack/GetTransactionDetails`, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ transactionId: txId }),
      });
      const text = await r.text();
      let parsed: any = null;
      try { parsed = JSON.parse(text); } catch {}
      return { status: r.status, ok: r.ok, count: Array.isArray(parsed) ? parsed.length : null, raw: text.slice(0, 400) };
    }, knownTxId);

    let saveTxResult: any = { skipped: true, reason: 'dryRun' };
    if (!dryRun && tx.ok && tx.transactionId) {
      // Step C: SaveTransaction with action="Save" (NO status change)
      const fullTx = await frame.evaluate(async (txId) => {
        const r = await fetch(`/ServiceStack/GetTransaction`, {
          method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ transactionId: txId, transactionType: 0 }),
        });
        return r.ok ? await r.json() : null;
      }, knownTxId);
      const fullDet = await frame.evaluate(async (txId) => {
        const r = await fetch(`/ServiceStack/GetTransactionDetails`, {
          method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ transactionId: txId }),
        });
        return r.ok ? await r.json() : null;
      }, knownTxId);
      saveTxResult = await frame.evaluate(async (args) => {
        const { userId, transaction, transactionDetails } = args as any;
        const r = await fetch(`/ServiceStack/SaveTransaction`, {
          method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            userId,
            transaction,
            transactionDetails,
            applyRecords: [],
            action: 'Save',
            attachmentFileParameters: null,
            isNew: false,
            PurchaseOrderId: '',
            preWorkflowSave: null,
            testForModifications: true,
            templateId: 0,
          }),
        });
        const text = await r.text();
        let parsed: any = null;
        try { parsed = JSON.parse(text); } catch {}
        return { status: r.status, validationMessage: parsed?.validation?.validationMessage ?? null, raw: text.slice(0, 400) };
      }, { userId: 'b0c1b456-c561-4869-b044-ee493814437a', transaction: fullTx, transactionDetails: Array.isArray(fullDet) ? fullDet : [] });
    }

    // Step D: re-GET the form to see if it recovered
    const formAfter = await frame.evaluate(async (id) => {
      const r = await fetch(`/ServiceStack/DailySalesSummaries/${id}`, { credentials: 'include', headers: { Accept: 'application/json' } });
      const text = await r.text();
      let parsed: any = null;
      try { parsed = JSON.parse(text); } catch {}
      return { status: r.status, validationMessage: parsed?.validation?.validationMessage ?? null, hasModel: parsed?.model != null, transactionId: parsed?.transactionId };
    }, formId);

    return { formId, knownTxId, dryRun, getTransaction: tx, getTransactionDetails: det, saveTransaction: saveTxResult, formAfter };
  } finally { await browser.close(); }
}

// ─── Probe: read DSS grid (the report's source) for given locations ─────────
export async function probeGridStatus(date: string, locations: string[]): Promise<any> {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }});
  const page = await ctx.newPage();
  try {
    await r365Login(page);
    const map = await fetchDSSStatusMap(page, date);
    const out: any = {};
    for (const loc of locations) out[loc] = map.get(loc) || { error: 'not in grid' };
    return out;
  } finally { await browser.close(); }
}

// ─── Probe: dump full form-GET model so we can find a field's source ────────
export async function probeDumpForm(date: string, location: string): Promise<any> {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }});
  const page = await ctx.newPage();
  try {
    await r365Login(page);
    const formUrls = await getDSSFormUrls(page, date);
    const formUrl = formUrls.get(location);
    if (!formUrl) return { error: 'no formUrl' };
    const formId = formUrl.split('/').pop()!;
    await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
    await page.waitForTimeout(3000);
    const frame = page.frames().find(f => /DailySalesSummary/i.test(f.url()));
    if (!frame) return { error: 'no iframe' };
    const json = await frame.evaluate(async (id) => {
      const r = await fetch(`/ServiceStack/DailySalesSummaries/${id}`, { credentials: 'include', headers: { Accept: 'application/json' } });
      if (!r.ok) return { __error: `HTTP ${r.status}` };
      const txt = await r.text();
      return { topKeys: Object.keys(JSON.parse(txt)), bodyLen: txt.length, fullBody: txt.length < 500 ? txt : null, parsed: JSON.parse(txt) };
    }, formId);
    const m = (json as any).parsed?.model || {};
    // find any key whose value looks like a transactionId-style GUID OR matches the known tx GUID
    const knownTx = '1bfd2b6f-8e3f-f111-aa55-00224845b867';
    const matchKeys: any[] = [];
    for (const [k, v] of Object.entries(m)) {
      if (typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) && v.toLowerCase() !== formId.toLowerCase()) {
        matchKeys.push({ key: k, value: v, isKnownTx: v.toLowerCase() === knownTx.toLowerCase() });
      }
    }
    // Also dump every key whose name mentions transaction/journal/id
    const txish = Object.keys(m).filter(k => /(transaction|journal|^id$|_id$)/i.test(k));
    const txishMap: Record<string, any> = {};
    for (const k of txish) txishMap[k] = m[k];
    // ALSO dump every model key + value (truncated) so we can search externally
    const allKeys = Object.keys(m).sort();
    return { formId, totalKeys: allKeys.length, guidFields: matchKeys.slice(0, 30), txish: txishMap, topKeys: (json as any).topKeys, bodyLen: (json as any).bodyLen, fullBody: (json as any).fullBody };
  } finally {
    await browser.close();
  }
}

// ─── Probe: un-approve a DSS row via API (for end-to-end testing) ───────────
export async function probeUnapprove(date: string, location: string): Promise<any> {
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
    const formUrls = await getDSSFormUrls(page, date);
    const formUrl = formUrls.get(location);
    if (!formUrl) return { error: 'no formUrl' };
    const formId = formUrl.split('/').pop()!;
    await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
    await page.waitForTimeout(3000);
    const frame = page.frames().find(f => /DailySalesSummary/i.test(f.url()));
    if (!frame) return { error: 'no iframe' };

    const before = await frame.evaluate(async (id) => {
      const r = await fetch(`/ServiceStack/DailySalesSummaries/${id}`, { credentials: 'include', headers: { Accept: 'application/json' } });
      return r.ok ? await r.json() : { __error: `HTTP ${r.status}` };
    }, formId);
    const beforeBody  = before as any;
    const beforeModel = beforeBody.model || {};
    const beforeTxId  = beforeBody.transactionId;
    const userId = beforeModel.userId || 'b0c1b456-c561-4869-b044-ee493814437a';

    // GetTransaction
    const tx = await frame.evaluate(async (txId) => {
      const r = await fetch(`/ServiceStack/GetTransaction`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ transactionId: txId, transactionType: 0 }) });
      const text = await r.text();
      if (!r.ok) return { __error: `HTTP ${r.status} body=${text.slice(0, 500)}` };
      try { return JSON.parse(text); } catch { return { __error: `non-JSON body: ${text.slice(0, 300)}` }; }
    }, beforeTxId);
    if ((tx as any).__error) return { error: (tx as any).__error, beforeTxId };
    const transaction = { ...(tx as any), approvalStatus: 1 };

    const det = await frame.evaluate(async (txId) => {
      const r = await fetch(`/ServiceStack/GetTransactionDetails`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ transactionId: txId }) });
      return r.ok ? await r.json() : { __error: `HTTP ${r.status}` };
    }, beforeTxId);
    const transactionDetails = Array.isArray(det) ? det : [];

    // SaveTransaction with action="Unapprove"
    const saveTx = await frame.evaluate(async (args) => {
      const { userId, transaction, transactionDetails } = args as any;
      const r = await fetch(`/ServiceStack/SaveTransaction`, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ userId, transaction, transactionDetails, applyRecords: [], action: 'Unapprove', attachmentFileParameters: null, isNew: false, PurchaseOrderId: '', preWorkflowSave: null, testForModifications: true, templateId: 0 }),
      });
      const text = await r.text();
      let parsed: any = null; try { parsed = JSON.parse(text); } catch {}
      return { status: r.status, validationMessage: parsed?.validation?.validationMessage ?? null, raw: text.slice(0, 300) };
    }, { userId, transaction, transactionDetails });

    // PUT model with status=1
    const mutated = { ...beforeModel, dm_ApprovalStatus: 1, approvalStatus: 1 };
    const putResp = await frame.evaluate(async (args) => {
      const { id, userId, model } = args as any;
      const r = await fetch(`/ServiceStack/DailySalesSummaries`, {
        method: 'PUT', credentials: 'include',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ Id: id, userId, dailySalesSummary: model }),
      });
      const text = await r.text();
      let parsed: any = null; try { parsed = JSON.parse(text); } catch {}
      return { status: r.status, echoStatus: parsed?.model?.dm_ApprovalStatus ?? null, raw: text.slice(0, 300) };
    }, { id: formId, userId, model: mutated });

    await page.waitForTimeout(500);
    const after = await frame.evaluate(async (id) => {
      const r = await fetch(`/ServiceStack/DailySalesSummaries/${id}`, { credentials: 'include', headers: { Accept: 'application/json' } });
      return r.ok ? await r.json() : { __error: `HTTP ${r.status}` };
    }, formId);
    return {
      formId,
      before: { approvalStatus: beforeModel.dm_ApprovalStatus, Deposit1: beforeModel.Deposit1 },
      saveTx,
      putResp,
      after: { approvalStatus: (after as any).model?.dm_ApprovalStatus, Deposit1: (after as any).model?.Deposit1 },
      verdict: (after as any).model?.dm_ApprovalStatus === 1 ? 'UNAPPROVED' : 'STILL-APPROVED',
    };
  } finally {
    await browser.close();
  }
}

// ─── Probe: try writing Deposit1 to a single form and read it back ──────────
// Definitively answers: does R365 accept a Deposit1 PUT or silently drop it?
// Reads → mutates Deposit1 + dm_TotalDeposit → PUTs → re-reads → reports.
// Returns the before/after of every relevant field plus the PUT response.
export async function probeDepositWrite(
  date:     string,
  location: string,
  amount:   number,
): Promise<any> {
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
    const formUrls = await getDSSFormUrls(page, date);
    const formUrl = formUrls.get(location);
    if (!formUrl) return { error: 'no formUrl' };
    const formId = formUrl.split('/').pop()!;

    await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
    await page.waitForTimeout(3000);
    const frame = page.frames().find(f => /DailySalesSummary/i.test(f.url()));
    if (!frame) return { error: 'no iframe' };

    // BEFORE: read the model
    const before = await frame.evaluate(async (id) => {
      const r = await fetch(`/ServiceStack/DailySalesSummaries/${id}`, { credentials: 'include', headers: { Accept: 'application/json' } });
      return r.ok ? await r.json() : { __error: `HTTP ${r.status}` };
    }, formId);
    if ((before as any).__error) return { error: (before as any).__error };
    const beforeModel = (before as any).model || {};

    // Get userId from any captured session field — re-use the embedded one
    const userId = beforeModel.userId || beforeModel.dm_UserId || beforeModel.UserId || 'b0c1b456-c561-4869-b044-ee493814437a';

    // MUTATE: copy model, set Deposit1, leave ApprovalStatus alone (don't approve yet)
    const mutatedModel = { ...beforeModel };
    mutatedModel.Deposit1 = amount;
    mutatedModel.dm_TotalDeposit = amount;
    mutatedModel.dm_totaldeposit_Base = amount;

    // PUT
    const putResp = await frame.evaluate(async (args) => {
      const { id, userId, model } = args as any;
      const r = await fetch(`/ServiceStack/DailySalesSummaries`, {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ Id: id, userId, dailySalesSummary: model }),
      });
      const text = await r.text();
      let parsed: any = null;
      try { parsed = JSON.parse(text); } catch {}
      return { status: r.status, validationMessage: parsed?.validation?.validationMessage ?? null, modelEcho: parsed?.model ? { Deposit1: parsed.model.Deposit1, dm_TotalDeposit: parsed.model.dm_TotalDeposit, depositEditable: parsed.model.depositEditable } : null, raw: text.slice(0, 1500) };
    }, { id: formId, userId, model: mutatedModel });

    // AFTER: re-read independently (don't trust the PUT echo)
    await page.waitForTimeout(1000);
    const after = await frame.evaluate(async (id) => {
      const r = await fetch(`/ServiceStack/DailySalesSummaries/${id}`, { credentials: 'include', headers: { Accept: 'application/json' } });
      return r.ok ? await r.json() : { __error: `HTTP ${r.status}` };
    }, formId);
    const afterModel = ((after as any).model || {});

    return {
      formId,
      sentAmount: amount,
      before: {
        Deposit1: beforeModel.Deposit1,
        dm_TotalDeposit: beforeModel.dm_TotalDeposit,
        depositEditable: beforeModel.depositEditable,
        approvalStatus: beforeModel.dm_ApprovalStatus,
      },
      putResp,
      after: {
        Deposit1: afterModel.Deposit1,
        dm_TotalDeposit: afterModel.dm_TotalDeposit,
        depositEditable: afterModel.depositEditable,
        approvalStatus: afterModel.dm_ApprovalStatus,
      },
      verdict: afterModel.Deposit1 === amount ? 'ACCEPTED' : 'REJECTED-OR-IGNORED',
    };
  } finally {
    await browser.close();
  }
}

// ─── Playwright: Save (approve) DSS entries ───────────────────────────────────

// API-direct approval. Replaces the vision-LLM-driven UI clicking we used to
// run (flaky, slow, ~60s per location, frequent false-positive self-reports).
// Reverse-engineered from R365's Angular handler on 2026-04-24.
//
// GUARD RAILS (in order, all learned from production damage 2026-04-24):
//   G1. Form GET pre-flight: if R365 returns validationMessage / null model /
//       null transactionId, refuse — row is already in a broken state, do
//       NOT make it worse. (Bird Road / Hollywood / Quail Roost mode.)
//   G2. Form-status check: if model.dm_ApprovalStatus === 2, treat as
//       no-op success. R365's UI hides the Approve button via ng-if for
//       Approved rows; we must replicate that. Calling SaveTransaction(
//       action="Approve") on an already-Approved row breaks it. (Quail
//       Roost case 2026-04-24.)
//   G3. Journal-status check (defence in depth): if GetTransaction returns
//       transaction.approvalStatus === 2, refuse — same failure mode as G2,
//       but catches the case where form & journal disagree.
//
// HAPPY PATH (when all guards pass):
//   1. POST /ServiceStack/GetTransaction        { transactionId, transactionType: 0 }
//                                                  → returns the underlying GL journal transaction
//   2. POST /ServiceStack/GetTransactionDetails { transactionId }
//                                                  → returns the journal lines (debits/credits)
//   3. POST /ServiceStack/SaveTransaction       { userId, transaction(approvalStatus=2),
//                                                  transactionDetails, action: "Approve", ... }
//                                                  → commits the journal as approved
//   4. PUT  /ServiceStack/DailySalesSummaries   { Id, userId, dailySalesSummary(dm_ApprovalStatus=2,
//                                                  approvalStatus=2, Deposit1=value) }
//                                                  → finalizes the DSS form approval
//   1. POST /ServiceStack/GetTransaction        { transactionId, transactionType: 0 }
//                                                  → returns the underlying GL journal transaction
//   2. POST /ServiceStack/GetTransactionDetails { transactionId }
//                                                  → returns the journal lines (debits/credits)
//   3. POST /ServiceStack/SaveTransaction       { userId, transaction(approvalStatus=2),
//                                                  transactionDetails, action: "Approve", ... }
//                                                  → commits the journal as approved
//   4. PUT  /ServiceStack/DailySalesSummaries   { Id, userId, dailySalesSummary(dm_ApprovalStatus=2,
//                                                  approvalStatus=2, Deposit1=value) }
//                                                  → finalizes the DSS form approval
// Skipping SaveTransaction makes step 4 silently fail (it accepts the PUT but
// echoes back dm_ApprovalStatus=1) — R365 won't approve a DSS row whose
// underlying journal hasn't been committed-as-approved first.
// `depositEditable: "0"` in the model is a UI hint (controls Kendo widget
// rendering), NOT a server enforcement — the API accepts deposit writes
// regardless. Real readonly is `transactionFlags.depositReadOnly`.
// ─── Save Deposits Only (the safe, demo-ready flow) ────────────────────────
// Writes Deposit1 to a DSS row via direct API PUT. NO status mutation, NO
// SaveTransaction call. Operator still does the final Approve click in R365's
// UI — which fires the proper qe("Approve") sequence including SaveTransaction.
//
// Why this exists separately from approveDSSEntries:
//   - We empirically validated PUT-only deposit writes 2026-04-24 on Bird Road
//     (probeDepositWrite) — set Deposit1 cleanly, R365 auto-recalculated
//     dm_OverShort to 0, no breakage.
//   - The destructive failure mode is PUT with status mutation but no
//     SaveTransaction first. We're explicitly NOT touching status here.
//   - R365's UI Save button is dirty-checked at the Kendo widget layer; we
//     can't trigger it by setting model fields via Angular $apply (verified
//     2026-04-24 via captureSaveAPI — qe("Save") fired but no XHR followed).
//   - So we bypass qe() and go straight to PUT. Same endpoint R365 uses,
//     just no SaveTransaction (which is journal-level; deposit is form-level).
//
// ─── Reusable: write Deposit1 to a single form on an already-logged-in page ──
//
// Same write logic as saveDSSDeposits' inner loop, but takes an existing Page
// — no browser launch, no login, no grid scrape. Used by approveViaVision to
// fund the form's Deposit1 field BEFORE the vision agent clicks Approve, so
// R365 doesn't lock in an unrecorded-cash-deposit shortage. Written as a
// shared primitive so saveDSSDeposits' bulk path and the per-row commit path
// take exactly the same accounting actions.
//
// Behaviour:
//   • If form is broken (validationMessage, null model, null transactionId) → reject
//   • If current Deposit1 + dm_TotalDeposit already match `deposit` to the cent → no-op success
//   • Otherwise: PUT the model with Deposit1, dm_TotalDeposit, dm_totaldeposit_Base = deposit,
//     verify with a fresh GET, return ok + the values R365 echoed back
//
// Returns ok=false with reason on any failure mode; never throws.

export interface DepositWriteResult {
  ok:                boolean;
  reason:            string;
  writtenDeposit:    number;
  echoedDeposit:     number | null;
  echoedTotalDeposit: number | null;
  echoedOverShort:   number | null;
  noop:              boolean;            // true when Deposit1 already correct
  journalBalanced:   boolean | null;
  journalDelta:      number | null;
  depositLineFound:  boolean | null;
}

export async function writeDepositInPlace(
  page:    Page,
  formUrl: string,
  deposit: number,
): Promise<DepositWriteResult> {
  const empty: DepositWriteResult = {
    ok: false, reason: '', writtenDeposit: deposit,
    echoedDeposit: null, echoedTotalDeposit: null, echoedOverShort: null,
    noop: false, journalBalanced: null, journalDelta: null, depositLineFound: null,
  };

  await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
  await page.waitForTimeout(2_500);
  const frame = page.frames().find(f => /DailySalesSummary/i.test(f.url()));
  if (!frame) return { ...empty, reason: 'iframe did not load' };

  const formId = formUrl.split('/').pop()!;

  // 1. GET form
  const getResp = await frame.evaluate(async (id) => {
    const r = await fetch(`/ServiceStack/DailySalesSummaries/${id}`, {
      credentials: 'include',
      headers:     { Accept: 'application/json' },
    });
    if (!r.ok) return { __error: `HTTP ${r.status}` };
    return await r.json();
  }, formId).catch(err => ({ __error: err?.message ?? String(err) }));
  if ((getResp as any).__error) return { ...empty, reason: `form GET failed: ${(getResp as any).__error}` };

  const respBody = getResp as any;
  const formValidation = respBody?.validation?.validationMessage;
  if (formValidation || respBody.model == null || respBody.transactionId == null) {
    return { ...empty, reason: `R365 form is broken: ${formValidation || 'model/transactionId is null'}` };
  }

  const model = { ...respBody.model };
  if (!model.Id) return { ...empty, reason: 'form GET returned no model.Id' };

  const currentDeposit      = Number(model.Deposit1) || 0;
  const currentTotalDeposit = Number(model.dm_TotalDeposit) || 0;
  if (Math.abs(currentDeposit - deposit) < 0.01 && Math.abs(currentTotalDeposit - deposit) < 0.01) {
    return {
      ...empty,
      ok:                  true,
      noop:                true,
      reason:              `Deposit1 already $${currentDeposit.toFixed(2)} (no change needed)`,
      echoedDeposit:       currentDeposit,
      echoedTotalDeposit:  currentTotalDeposit,
      echoedOverShort:     Number(model.dm_OverShort) || 0,
    };
  }

  // 2. Mutate model — same fields saveDSSDeposits writes (proven safe via
  // probeDepositWrite on Bird Road 2026-04-24). dm_OverShort is intentionally
  // left alone — R365 auto-recalculates it from dm_TotalDeposit.
  const userId = model.userId || model.dm_UserId || model.UserId
               || 'b0c1b456-c561-4869-b044-ee493814437a';
  model.Deposit1             = deposit;
  model.dm_TotalDeposit      = deposit;
  model.dm_totaldeposit_Base = deposit;

  // 3. PUT
  const putResp = await frame.evaluate(async (args) => {
    const { id, userId, model } = args as any;
    const r = await fetch(`/ServiceStack/DailySalesSummaries`, {
      method:      'PUT',
      credentials: 'include',
      headers:     { 'Content-Type': 'application/json', Accept: 'application/json' },
      body:        JSON.stringify({ Id: id, userId, dailySalesSummary: model }),
    });
    const text = await r.text();
    let parsed: any = null;
    try { parsed = JSON.parse(text); } catch {}
    return {
      status:            r.status,
      validationMessage: parsed?.validation?.validationMessage ?? null,
      echoDeposit:       parsed?.model?.Deposit1 ?? null,
      echoTotalDeposit:  parsed?.model?.dm_TotalDeposit ?? null,
      echoOverShort:     parsed?.model?.dm_OverShort ?? null,
      rawSnippet:        text.slice(0, 400),
    };
  }, { id: formId, userId, model });

  if (putResp.status !== 200) return { ...empty, reason: `PUT status=${putResp.status} body=${putResp.rawSnippet}` };
  if (putResp.validationMessage) return { ...empty, reason: `R365 validation: ${putResp.validationMessage}` };
  if (Math.abs((Number(putResp.echoDeposit) || 0) - deposit) > 0.01) {
    return { ...empty, reason: `PUT echo Deposit1=${putResp.echoDeposit}, expected ${deposit}` };
  }

  // 4. Verify with a fresh GET — both Deposit1 and dm_TotalDeposit must
  // reflect the write. The grid/report layer reads dm_TotalDeposit, so if
  // only Deposit1 sticks the books appear right on the form but wrong on
  // every report.
  await page.waitForTimeout(400);
  const verify = await frame.evaluate(async (id) => {
    const r = await fetch(`/ServiceStack/DailySalesSummaries/${id}`, {
      credentials: 'include',
      headers:     { Accept: 'application/json' },
    });
    if (!r.ok) return { __error: `HTTP ${r.status}` };
    return await r.json();
  }, formId).catch(err => ({ __error: err?.message ?? String(err) }));
  if ((verify as any).__error) return { ...empty, reason: `verify GET failed: ${(verify as any).__error}` };
  const verifyModel = (verify as any).model || {};
  if (Math.abs((Number(verifyModel.Deposit1) || 0) - deposit) > 0.01) {
    return { ...empty, reason: `post-PUT GET shows Deposit1=${verifyModel.Deposit1}, expected ${deposit}` };
  }
  if (Math.abs((Number(verifyModel.dm_TotalDeposit) || 0) - deposit) > 0.01) {
    return { ...empty, reason: `post-PUT GET shows dm_TotalDeposit=${verifyModel.dm_TotalDeposit}, expected ${deposit}` };
  }

  // 5. Optional journal coherence sanity (non-fatal — surfaces in result)
  let journalBalanced: boolean | null = null;
  let journalDelta:    number | null = null;
  let depositLineFound: boolean | null = null;
  try {
    const txId = respBody.transactionId;
    const journalRaw = await frame.evaluate(async (id) => {
      const r = await fetch(`/ServiceStack/GetTransactionDetails`, {
        method:      'POST',
        credentials: 'include',
        headers:     { 'Content-Type': 'application/json', Accept: 'application/json' },
        body:        JSON.stringify({ transactionId: id }),
      });
      if (!r.ok) return { __error: `HTTP ${r.status}` };
      return await r.json();
    }, txId);
    if (!(journalRaw as any).__error) {
      const lines: any[] = Array.isArray(journalRaw) ? journalRaw : [];
      const totalDebit  = lines.reduce((s, l) => s + (Number(l.debit)  || 0), 0);
      const totalCredit = lines.reduce((s, l) => s + (Number(l.credit) || 0), 0);
      journalDelta = Math.round((totalDebit - totalCredit) * 100) / 100;
      journalBalanced = Math.abs(journalDelta) < 0.01;
      depositLineFound = lines.some(l => {
        const name    = String(l.name    || '').toLowerCase();
        const comment = String(l.comment || '').toLowerCase();
        const debit   = Number(l.debit) || 0;
        return (name.includes('deposit 1') || comment.includes('deposit 1'))
            && Math.abs(debit - deposit) < 0.50;
      });
    }
  } catch { /* journal probe is informational */ }

  return {
    ok:                 true,
    reason:             `Deposit1=$${deposit.toFixed(2)} written and verified (was $${currentDeposit.toFixed(2)})`,
    writtenDeposit:     deposit,
    echoedDeposit:      Number(verifyModel.Deposit1)       || 0,
    echoedTotalDeposit: Number(verifyModel.dm_TotalDeposit) || 0,
    echoedOverShort:    Number(verifyModel.dm_OverShort)   || 0,
    noop:               false,
    journalBalanced,
    journalDelta,
    depositLineFound,
  };
}

// ─── Modal dismissal ───────────────────────────────────────────────────────
//
// R365 occasionally surfaces promotional modals (e.g. "Accounting 101")
// that overlay the DSS form and block all interaction. These are NOT part
// of any approve / type / save workflow — they're just UX noise. Dismissing
// them deterministically lets the vision agent's screenshots show the
// actual form rather than the popup.
//
// Strategy: try a small ordered list of safe selectors with short timeouts,
// treat every failure as non-fatal. If nothing matches, proceed.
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
      await page.waitForTimeout(400);
    } catch {
      // Selector not found OR click intercepted — try the next pattern.
    }
  }
  try {
    const stillOpen = await page.locator('[role="dialog"]').first().isVisible({ timeout: 200 }).catch(() => false);
    if (stillOpen) {
      await page.keyboard.press('Escape');
      dismissed.push('Escape key fallback');
      await page.waitForTimeout(400);
    }
  } catch { /* ignore */ }
  return dismissed;
}

// ─── Read-only journal probe ───────────────────────────────────────────────
//
// Pure read: hits R365's GetTransactionDetails for the form's transaction
// and reports whether a "Deposit 1" journal line item exists with a debit
// matching the expected amount. Used by the LangGraph commit path to
// verify, AFTER the vision-typing step, that the typing actually caused
// R365 to materialise the journal line — the missing step in the 05-08
// regression. No mutation; safe to call at any point.
export interface JournalDepositLineProbe {
  ok:               boolean;
  reason?:          string;
  journalBalanced:  boolean | null;
  journalDelta:     number | null;
  depositLineFound: boolean | null;
  /** When the line is present, its debit amount; null otherwise. */
  depositLineDebit: number | null;
  /** Echo of the form-layer Deposit1 (informational; the journal line is the source of truth). */
  formDeposit1:     number | null;
}

export async function probeJournalForDepositLine(
  page:             Page,
  formUrl:          string,
  expectedDeposit:  number,
): Promise<JournalDepositLineProbe> {
  const empty: JournalDepositLineProbe = {
    ok: false, journalBalanced: null, journalDelta: null,
    depositLineFound: null, depositLineDebit: null, formDeposit1: null,
  };

  await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
  await page.waitForTimeout(2_500);
  const frame = page.frames().find(f => /DailySalesSummary/i.test(f.url()));
  if (!frame) return { ...empty, reason: 'iframe did not load' };

  const formId = formUrl.split('/').pop()!;

  const formGet = await frame.evaluate(async (id) => {
    const r = await fetch(`/ServiceStack/DailySalesSummaries/${id}`, {
      credentials: 'include', headers: { Accept: 'application/json' },
    });
    if (!r.ok) return { __error: `HTTP ${r.status}` };
    return await r.json();
  }, formId).catch(err => ({ __error: err?.message ?? String(err) }));
  if ((formGet as any).__error) return { ...empty, reason: `form GET failed: ${(formGet as any).__error}` };

  const body  = formGet as any;
  const txId  = body?.transactionId;
  const model = body?.model || {};
  if (!txId) return { ...empty, reason: 'form GET returned no transactionId' };

  const formDeposit1 = Number(model.Deposit1) || 0;

  const journalRaw = await frame.evaluate(async (id) => {
    const r = await fetch(`/ServiceStack/GetTransactionDetails`, {
      method:      'POST',
      credentials: 'include',
      headers:     { 'Content-Type': 'application/json', Accept: 'application/json' },
      body:        JSON.stringify({ transactionId: id }),
    });
    if (!r.ok) return { __error: `HTTP ${r.status}` };
    return await r.json();
  }, txId);
  if ((journalRaw as any).__error) {
    return { ...empty, formDeposit1, reason: `GetTransactionDetails failed: ${(journalRaw as any).__error}` };
  }

  const lines: any[] = Array.isArray(journalRaw) ? journalRaw : [];
  const totalDebit  = lines.reduce((s, l) => s + (Number(l.debit)  || 0), 0);
  const totalCredit = lines.reduce((s, l) => s + (Number(l.credit) || 0), 0);
  const journalDelta    = Math.round((totalDebit - totalCredit) * 100) / 100;
  const journalBalanced = Math.abs(journalDelta) < 0.01;

  const depositLine = lines.find(l => {
    const name    = String(l.name    || '').toLowerCase();
    const comment = String(l.comment || '').toLowerCase();
    return name.includes('deposit 1') || comment.includes('deposit 1');
  });

  const depositLineDebit = depositLine ? (Number(depositLine.debit) || 0) : null;
  const depositLineFound = !!depositLine
    && depositLineDebit != null
    && Math.abs(depositLineDebit - expectedDeposit) < 0.50;

  return {
    ok:               true,
    journalBalanced,
    journalDelta,
    depositLineFound,
    depositLineDebit,
    formDeposit1,
  };
}

// Returns saved/failed/reasons in the same shape as approveDSSEntries so it
// plugs into the same audit-log pipeline.
export async function saveDSSDeposits(
  date:            string,
  depositAmounts:  Record<string, number>,
): Promise<{ saved: string[]; failed: string[]; reasons: Record<string, string> }> {
  const saved:   string[] = [];
  const failed:  string[] = [];
  const reasons: Record<string, string> = {};
  const locations = Object.keys(depositAmounts);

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
    console.log('[dss-save-deposit] Logged in for save-deposit flow');

    const formUrls = await getDSSFormUrls(page, date);

    for (const location of locations) {
      const deposit = depositAmounts[location];
      const formUrl = formUrls.get(location);
      if (!formUrl) {
        failed.push(location);
        reasons[location] = `no DSS row found for ${date} in R365 grid`;
        console.error(`[dss-save-deposit] ${location}: ${reasons[location]}`);
        continue;
      }
      const formId = formUrl.split('/').pop()!;

      try {
        await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
        await page.waitForTimeout(2500);
        const frame = page.frames().find(f => /DailySalesSummary/i.test(f.url()));
        if (!frame) throw new Error('iframe did not load');

        // 1. GET form
        const getResp = await frame.evaluate(async (id) => {
          const r = await fetch(`/ServiceStack/DailySalesSummaries/${id}`, {
            credentials: 'include',
            headers:     { Accept: 'application/json' },
          });
          if (!r.ok) return { __error: `HTTP ${r.status}` };
          return await r.json();
        }, formId);
        if ((getResp as any).__error) throw new Error(`form GET failed: ${(getResp as any).__error}`);
        const respBody = getResp as any;

        // GUARD G1: refuse if R365 already considers the row broken
        const formValidation = respBody?.validation?.validationMessage;
        if (formValidation || respBody.model == null || respBody.transactionId == null) {
          throw new Error(
            `R365 form is in a broken state for ${location} ${date}: ` +
            `${formValidation || 'model/transactionId is null'}. ` +
            `Recovery: in R365 → Daily Sales Summary list → delete this row (must be Unapproved). ` +
            `R365 Connect Tool will auto-repoll from POS within ~30 min and recreate the row with a fresh journal.`
          );
        }

        const model = { ...respBody.model };
        if (!model.Id) throw new Error('form GET returned no model.Id');

        // No-op skip if BOTH Deposit1 AND dm_TotalDeposit already match
        // (within 1 cent). If only Deposit1 matches but dm_TotalDeposit
        // doesn't, we still need to save to heal the inconsistency.
        const currentDeposit      = Number(model.Deposit1) || 0;
        const currentTotalDeposit = Number(model.dm_TotalDeposit) || 0;
        if (Math.abs(currentDeposit - deposit) < 0.01 && Math.abs(currentTotalDeposit - deposit) < 0.01) {
          saved.push(location);
          reasons[location] = `Deposit1 and dm_TotalDeposit already $${currentDeposit.toFixed(2)} (no change needed)`;
          console.log(`[dss-save-deposit] ${location} — already at $${currentDeposit.toFixed(2)}, skipping (no-op)`);
          continue;
        }

        // userId from model, or fallback to Travis's GUID
        const userId = model.userId || model.dm_UserId || model.UserId
                     || 'b0c1b456-c561-4869-b044-ee493814437a';

        // 2. Mutate model: Deposit1 + the grid-visible totals that the UI
        // normally computes client-side when an operator types.
        //
        // CORRECTION 2026-04-24 (second test on Islamorada): R365 does NOT
        // auto-recalculate dm_TotalDeposit from Deposit1. If we set only
        // Deposit1, the grid shows TotalDeposit=0 and the books are wrong.
        // We must also set dm_TotalDeposit (grid visible) and the _Base
        // mirror. R365 DOES auto-recalculate dm_OverShort from dm_TotalDeposit
        // vs expected cash — that one we leave alone (proven on Bird Road
        // earlier: dm_OverShort went -275.9 → 0 without being explicitly set).
        //
        // Safe because: setting deposit fields is deposit-only — not the
        // destructive combo (status fields without SaveTransaction) that
        // broke Bird Road this morning.
        model.Deposit1             = deposit;
        model.dm_TotalDeposit      = deposit;
        model.dm_totaldeposit_Base = deposit;

        // 3. PUT
        const putResp = await frame.evaluate(async (args) => {
          const { id, userId, model } = args as any;
          const r = await fetch(`/ServiceStack/DailySalesSummaries`, {
            method:      'PUT',
            credentials: 'include',
            headers:     { 'Content-Type': 'application/json', Accept: 'application/json' },
            body:        JSON.stringify({ Id: id, userId, dailySalesSummary: model }),
          });
          const text = await r.text();
          let parsed: any = null;
          try { parsed = JSON.parse(text); } catch {}
          return {
            status:            r.status,
            validationMessage: parsed?.validation?.validationMessage ?? null,
            echoDeposit:       parsed?.model?.Deposit1 ?? null,
            echoOverShort:     parsed?.model?.dm_OverShort ?? null,
            rawSnippet:        text.slice(0, 400),
          };
        }, { id: formId, userId, model });

        if (putResp.status !== 200) {
          throw new Error(`PUT status=${putResp.status} body=${putResp.rawSnippet}`);
        }
        if (putResp.validationMessage) {
          throw new Error(`R365 validation: ${putResp.validationMessage}`);
        }
        if (Math.abs((Number(putResp.echoDeposit) || 0) - deposit) > 0.01) {
          throw new Error(`PUT echo Deposit1=${putResp.echoDeposit}, expected ${deposit}`);
        }

        // 4. Independent verify GET — check BOTH Deposit1 AND dm_TotalDeposit
        // stuck. The grid/report reads from dm_TotalDeposit, so if that
        // didn't land, the books are still wrong.
        await page.waitForTimeout(400);
        const verify = await frame.evaluate(async (id) => {
          const r = await fetch(`/ServiceStack/DailySalesSummaries/${id}`, {
            credentials: 'include',
            headers:     { Accept: 'application/json' },
          });
          if (!r.ok) return { __error: `HTTP ${r.status}` };
          return await r.json();
        }, formId);
        if ((verify as any).__error) throw new Error(`verify GET failed: ${(verify as any).__error}`);
        const verifyModel = (verify as any).model || {};
        if (Math.abs((Number(verifyModel.Deposit1) || 0) - deposit) > 0.01) {
          throw new Error(`post-PUT GET shows Deposit1=${verifyModel.Deposit1}, expected ${deposit}`);
        }
        if (Math.abs((Number(verifyModel.dm_TotalDeposit) || 0) - deposit) > 0.01) {
          throw new Error(`post-PUT GET shows dm_TotalDeposit=${verifyModel.dm_TotalDeposit}, expected ${deposit} (grid/report layer would be wrong)`);
        }

        // 5. Journal coherence check — confirm the deposit landed as a real
        // journal line, and report whether the journal is balanced. We do
        // NOT fail the save if the journal is imbalanced (R365 may flag
        // pre-existing imbalances unrelated to our save — Islamorada 04/22
        // had a $10.80 imbalance independently of any of our writes). We
        // surface this as info so the operator can resolve in R365 before
        // approving.
        const txId = respBody.transactionId;
        const journalRaw = await frame.evaluate(async (id) => {
          const r = await fetch(`/ServiceStack/GetTransactionDetails`, {
            method:      'POST',
            credentials: 'include',
            headers:     { 'Content-Type': 'application/json', Accept: 'application/json' },
            body:        JSON.stringify({ transactionId: id }),
          });
          if (!r.ok) return { __error: `HTTP ${r.status}` };
          return await r.json();
        }, txId);

        let coherence = '';
        if ((journalRaw as any).__error) {
          coherence = ` [journal check skipped: ${(journalRaw as any).__error}]`;
        } else {
          const lines: any[] = Array.isArray(journalRaw) ? journalRaw : [];
          const totalDebit  = lines.reduce((s, l) => s + (Number(l.debit)  || 0), 0);
          const totalCredit = lines.reduce((s, l) => s + (Number(l.credit) || 0), 0);
          const diff = Math.round((totalDebit - totalCredit) * 100) / 100;
          const balanced = Math.abs(diff) < 0.01;

          // Find a journal line that represents our deposit. R365's UI shows
          // it as `name: "..."` or `comment: "Deposit 1 Amount - <loc>"` on a
          // 14200 - Undeposited Funds debit. We match either.
          const depositLine = lines.find(l => {
            const name = String(l.name || '').toLowerCase();
            const comment = String(l.comment || '').toLowerCase();
            const debit = Number(l.debit) || 0;
            return (name.includes('deposit 1') || comment.includes('deposit 1'))
                && Math.abs(debit - deposit) < 0.50;
          });
          const depositLineAmount = depositLine ? Number(depositLine.debit) || 0 : null;
          const depositPresent = depositLine != null;

          coherence = ` [journal: D=$${totalDebit.toFixed(2)} C=$${totalCredit.toFixed(2)} ${balanced ? '✓ balanced' : `⚠ off by $${diff.toFixed(2)}`}; deposit line ${depositPresent ? `✓ found ($${depositLineAmount?.toFixed(2)})` : '✗ NOT found'}]`;
        }

        saved.push(location);
        reasons[location] = `Deposit1=$${deposit.toFixed(2)}, dm_TotalDeposit=$${verifyModel.dm_TotalDeposit}, dm_OverShort=${verifyModel.dm_OverShort} (was Deposit1=$${currentDeposit.toFixed(2)})${coherence}`;
        console.log(`[dss-save-deposit] ${location} OK — Deposit1=${verifyModel.Deposit1} dm_TotalDeposit=${verifyModel.dm_TotalDeposit} dm_OverShort=${verifyModel.dm_OverShort}${coherence}`);
      } catch (err: any) {
        failed.push(location);
        reasons[location] = err.message;
        console.error(`[dss-save-deposit] ${location} FAILED: ${err.message}`);
      }
    }
  } finally {
    await browser.close();
  }

  return { saved, failed, reasons };
}

export async function approveDSSEntries(
  date:            string,
  locations:       string[],
  depositAmounts?: Record<string, number>,  // Expected Deposit per location from Toast
): Promise<{ saved: string[]; failed: string[]; reasons: Record<string, string> }> {
  const saved:   string[] = [];
  const failed:  string[] = [];
  const reasons: Record<string, string> = {};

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
    console.log('[dss-approve] Logged in for API approval flow');

    const formUrls = await getDSSFormUrls(page, date);

    for (const location of locations) {
      const deposit = depositAmounts?.[location] ?? null;
      const formUrl = formUrls.get(location);
      if (!formUrl) {
        failed.push(location);
        reasons[location] = `no DSS row found for ${date} in R365 grid`;
        console.error(`[dss-approve] ${location}: ${reasons[location]}`);
        continue;
      }
      const formId = formUrl.split('/').pop()!;

      try {
        // Navigate so the iframe loads with proper auth cookies — iframe-scoped
        // fetch() then carries the right session/referer for the legacy API.
        await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
        await page.waitForTimeout(2500);
        const frame = page.frames().find(f => /DailySalesSummary/i.test(f.url()));
        if (!frame) throw new Error('iframe did not load');

        // 1. GET current DSS form. The response shape is:
        //   { validation, model, transactionId, location, dailyComments }
        // — note `transactionId` lives at the TOP level, not inside `model`.
        // The Angular handler uses it to fetch the journal transaction (step 2).
        const getResp = await frame.evaluate(async (id) => {
          const r = await fetch(`/ServiceStack/DailySalesSummaries/${id}`, {
            credentials: 'include',
            headers:     { Accept: 'application/json' },
          });
          if (!r.ok) return { __error: `HTTP ${r.status}` };
          return await r.json();
        }, formId);
        if ((getResp as any).__error) throw new Error(`form GET failed: ${(getResp as any).__error}`);
        const respBody = getResp as any;

        // GUARD: R365 reports the row as broken (orphaned journal). Do NOT
        // attempt SaveTransaction / PUT — a write would only deepen the
        // damage and we already learned today that R365 silently invalidates
        // the row on inconsistent input. Surface a precise reason and exit.
        const formValidation = respBody?.validation?.validationMessage;
        if (formValidation || respBody.model == null || respBody.transactionId == null) {
          throw new Error(
            `R365 form is in a broken state for ${location} ${date}: ` +
            `${formValidation || 'model/transactionId is null'}. ` +
            `Recovery: in R365 → Daily Sales Summary list → delete this row (must be Unapproved). ` +
            `R365 Connect Tool will auto-repoll from POS within ~30 min and recreate the row with a fresh journal.`
          );
        }

        const model = { ...respBody.model };
        const transactionIdFromResp: string = respBody.transactionId;
        if (!model.Id) throw new Error('form GET returned no model.Id');

        // GUARD: row is already Approved. R365's UI prevents this case by
        // hiding the Approve button via ng-if; our API has no such DOM-level
        // protection. Calling SaveTransaction(action="Approve") on a row that
        // is already at status=2 makes R365's lookup ("find an Unapproved
        // transaction for this DSS") return empty, which it then surfaces as
        // "No transactions exist for the specified DSS" AND nulls the form's
        // transactionId pointer as a defensive measure (proven empirically
        // 2026-04-24 on Quail Roost). We treat already-Approved as a no-op
        // success — same semantic as clicking a hidden button.
        if (model.dm_ApprovalStatus === 2 || model.approvalStatus === 2) {
          saved.push(location);
          reasons[location] = `already Approved in R365 (no-op; current Deposit1=${model.Deposit1}, dm_TotalDeposit=${model.dm_TotalDeposit})`;
          console.log(`[dss-approve] ${location} — already Approved, skipping (no-op)`);
          continue;
        }

        // userId travels in PUT/POST bodies. Fall back to Travis's GUID
        // (captured during reverse-engineering 2026-04-24) if the model
        // doesn't carry it.
        const userId = model.userId || model.dm_UserId || model.UserId
                     || 'b0c1b456-c561-4869-b044-ee493814437a';

        // 2. GET journal transaction (full body — gets fed back in step 3)
        const txResp = await frame.evaluate(async (txId) => {
          const r = await fetch(`/ServiceStack/GetTransaction`, {
            method:      'POST',
            credentials: 'include',
            headers:     { 'Content-Type': 'application/json', Accept: 'application/json' },
            body:        JSON.stringify({ transactionId: txId, transactionType: 0 }),
          });
          if (!r.ok) return { __error: `HTTP ${r.status}` };
          return await r.json();
        }, transactionIdFromResp);
        if ((txResp as any).__error) throw new Error(`GetTransaction failed: ${(txResp as any).__error}`);
        const transaction = { ...(txResp as any) };
        if (!transaction.transactionId) throw new Error('GetTransaction returned no transactionId');

        // GUARD: defense-in-depth — if the transaction itself is already
        // approved (could happen if form/journal got out of sync the other
        // way), skip rather than re-approving. Same Quail-Roost-style
        // failure mode if we proceed.
        const txStatusRaw = transaction.approvalStatus;
        const txStatusNum = Number(txStatusRaw);
        if (txStatusNum === 2 || txStatusRaw === '2') {
          saved.push(location);
          reasons[location] = `journal already Approved (form said status=${model.dm_ApprovalStatus} but transaction.approvalStatus=${txStatusRaw}). No-op skip.`;
          console.log(`[dss-approve] ${location} — journal already Approved (form/journal divergent), skipping (no-op)`);
          continue;
        }

        transaction.approvalStatus = 2;

        // 3. GET transaction details (the journal lines: debits/credits)
        const detailsResp = await frame.evaluate(async (txId) => {
          const r = await fetch(`/ServiceStack/GetTransactionDetails`, {
            method:      'POST',
            credentials: 'include',
            headers:     { 'Content-Type': 'application/json', Accept: 'application/json' },
            body:        JSON.stringify({ transactionId: txId }),
          });
          if (!r.ok) return { __error: `HTTP ${r.status}` };
          return await r.json();
        }, transactionIdFromResp);
        if ((detailsResp as any).__error) throw new Error(`GetTransactionDetails failed: ${(detailsResp as any).__error}`);
        const transactionDetails = Array.isArray(detailsResp) ? detailsResp : [];

        // 4. POST SaveTransaction with action="Approve" — commits the journal
        // as approved. Required before the form PUT will accept the status flip.
        const saveTxResp = await frame.evaluate(async (args) => {
          const { userId, transaction, transactionDetails } = args as any;
          const r = await fetch(`/ServiceStack/SaveTransaction`, {
            method:      'POST',
            credentials: 'include',
            headers:     { 'Content-Type': 'application/json', Accept: 'application/json' },
            body:        JSON.stringify({
              userId,
              transaction,
              transactionDetails,
              applyRecords:             [],
              action:                   'Approve',
              attachmentFileParameters: null,
              isNew:                    false,
              PurchaseOrderId:          '',
              preWorkflowSave:          null,
              testForModifications:     true,
              templateId:               0,
            }),
          });
          const text = await r.text();
          let parsed: any = null;
          try { parsed = JSON.parse(text); } catch {}
          return {
            status:            r.status,
            validationMessage: parsed?.validation?.validationMessage ?? parsed?.validationMessage ?? null,
            rawSnippet:        text.slice(0, 400),
          };
        }, { userId, transaction, transactionDetails });
        if (saveTxResp.status !== 200) {
          throw new Error(`SaveTransaction status=${saveTxResp.status} body=${saveTxResp.rawSnippet}`);
        }
        if (saveTxResp.validationMessage) {
          throw new Error(`SaveTransaction validation: ${saveTxResp.validationMessage}`);
        }

        // 5. Mutate the DSS form model.
        //
        // CORRECTION 2026-05-09: also set dm_TotalDeposit + _Base mirror when
        // a deposit is provided. The earlier "DELIBERATELY do NOT" comment
        // was wrong — saveDSSDeposits' independent verification on Islamorada
        // 2026-04-24 proved R365 does NOT auto-recompute dm_TotalDeposit from
        // Deposit1, and skipping these two fields leaves the grid showing
        // totalDeposit=0 even after the row is Approved. The 04/22 invalidation
        // was about setting STATUS fields without SaveTransaction first; the
        // deposit fields themselves are safe to set.
        //
        // R365 requires BOTH dm_ApprovalStatus (Dynamics-style) AND
        // approvalStatus (camelCase) be set — setting only one gets silently
        // ignored on PUT.
        if (deposit != null) {
          model.Deposit1             = deposit;
          model.dm_TotalDeposit      = deposit;
          model.dm_totaldeposit_Base = deposit;
        }
        model.dm_ApprovalStatus = 2;
        model.approvalStatus    = 2;

        // 6. PUT the DSS form — finalizes the approval.
        const putResp = await frame.evaluate(async (args) => {
          const { id, userId, model } = args as any;
          const r = await fetch(`/ServiceStack/DailySalesSummaries`, {
            method:      'PUT',
            credentials: 'include',
            headers:     { 'Content-Type': 'application/json', Accept: 'application/json' },
            body:        JSON.stringify({ Id: id, userId, dailySalesSummary: model }),
          });
          const text = await r.text();
          let parsed: any = null;
          try { parsed = JSON.parse(text); } catch {}
          return {
            status:            r.status,
            validationMessage: parsed?.validation?.validationMessage ?? null,
            echoStatus:        parsed?.model?.dm_ApprovalStatus ?? null,
            echoDeposit:       parsed?.model?.Deposit1 ?? null,
            rawSnippet:        text.slice(0, 400),
          };
        }, { id: formId, userId, model });

        if (putResp.status !== 200) {
          throw new Error(`PUT status=${putResp.status} body=${putResp.rawSnippet}`);
        }
        if (putResp.validationMessage) {
          throw new Error(`R365 validation: ${putResp.validationMessage}`);
        }
        if (putResp.echoStatus !== 2) {
          throw new Error(`PUT echo dm_ApprovalStatus=${putResp.echoStatus}, expected 2`);
        }
        if (deposit != null && Math.abs((Number(putResp.echoDeposit) || 0) - deposit) > 0.01) {
          throw new Error(`PUT echo Deposit1=${putResp.echoDeposit}, expected ${deposit}`);
        }

        // 4. Independent GET to confirm — never trust the PUT echo alone
        await page.waitForTimeout(400);
        const verify = await frame.evaluate(async (id) => {
          const r = await fetch(`/ServiceStack/DailySalesSummaries/${id}`, {
            credentials: 'include',
            headers:     { Accept: 'application/json' },
          });
          if (!r.ok) return { __error: `HTTP ${r.status}` };
          return await r.json();
        }, formId);
        if ((verify as any).__error) throw new Error(`verify GET failed: ${(verify as any).__error}`);
        const verifyModel = (verify as any).model || {};
        if (verifyModel.dm_ApprovalStatus !== 2) {
          throw new Error(`post-PUT GET shows dm_ApprovalStatus=${verifyModel.dm_ApprovalStatus}, expected 2`);
        }
        if (deposit != null && Math.abs((Number(verifyModel.Deposit1) || 0) - deposit) > 0.01) {
          throw new Error(`post-PUT GET shows Deposit1=${verifyModel.Deposit1}, expected ${deposit}`);
        }
        // dm_TotalDeposit is what the grid + reports read — if it didn't land,
        // the row is "approved" but the books would show $0 in the grid.
        if (deposit != null && Math.abs((Number(verifyModel.dm_TotalDeposit) || 0) - deposit) > 0.01) {
          throw new Error(`post-PUT GET shows dm_TotalDeposit=${verifyModel.dm_TotalDeposit}, expected ${deposit} (grid/report layer would be wrong)`);
        }

        saved.push(location);
        reasons[location] = `Approved — Deposit1=$${(Number(verifyModel.Deposit1) || 0).toFixed(2)}, dm_TotalDeposit=$${(Number(verifyModel.dm_TotalDeposit) || 0).toFixed(2)}, status=Approved`;
        console.log(`[dss-approve] ${location} OK — Deposit1=${verifyModel.Deposit1} dm_TotalDeposit=${verifyModel.dm_TotalDeposit} status=Approved`);
      } catch (err: any) {
        failed.push(location);
        reasons[location] = err.message;
        console.error(`[dss-approve] ${location} FAILED: ${err.message}`);
      }
    }
  } finally {
    await browser.close();
  }

  return { saved, failed, reasons };
}

// ─── Direct Playwright journal entry check (no vision loop) ──────────────────
// The R365 DSS form layout is consistent — Journal Entry is always the last tab.
// We navigate directly to the form URL (obtained via API intercept), click the
// tab by text, and read debit/credit either from the XHR response or the DOM.

export async function checkJournalEntryDirect(
  page:    Page,
  formUrl: string,
): Promise<JournalResult> {
  // Intercept GetTransactionDetails via page.route() — that's where R365 sends
  // the journal line items with debit/credit amounts when the tab loads.
  let journalFromApi: { debit: number; credit: number } | null = null;

  // Resolves as soon as GetTransactionDetails returns usable data — works whether
  // R365 auto-fetches it on page load or only after the tab is clicked.
  let _resolveJournal!: () => void;
  const journalReadyPromise = new Promise<void>(r => { _resolveJournal = r; });

  const jtdHandler = async (route: any) => {
    try {
      const resp = await route.fetch();
      const text: string = await resp.text();
      let body: any;
      try {
        body = JSON.parse(text);
      } catch {
        // Non-JSON response — pass it through unchanged. Tolerate already-
        // handled routes (same race as fetchDSSStatusMap; see comment there).
        try { await route.fulfill({ response: resp }); } catch { /* already handled */ }
        return;
      }
      const items: any[] = Array.isArray(body) ? body : (body?.value ?? body?.data ?? []);
      console.log(`[dss-workflow] GetTransactionDetails fired: items=${items.length}`);
      if (items.length > 0) {
        let d = 0, c = 0;
        for (const item of items) {
          d += Number(item.debit  ?? item.Debit  ?? item.debitAmount  ?? 0);
          c += Number(item.credit ?? item.Credit ?? item.creditAmount ?? 0);
        }
        d = Math.round(d * 100) / 100;
        c = Math.round(c * 100) / 100;
        if (d > 0 || c > 0) {
          journalFromApi = { debit: d, credit: c };
          console.log(`[dss-workflow] GetTransactionDetails: debit=${d} credit=${c} items=${items.length}`);
          _resolveJournal();
        }
      }
      try { await route.fulfill({ response: resp }); } catch { /* already handled */ }
    } catch {
      await route.continue().catch(() => {});
    }
  };

  await page.route('**/ServiceStack/GetTransactionDetails**', jtdHandler);

  try {
    await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
    await page.waitForTimeout(2500);

    // Click Journal Entry tab — four strategies in priority order, no screenshots needed
    let tabClicked = false;
    let tabStrategy = -1;
    const strategies: Array<() => Promise<void>> = [
      async () => { await page.locator('[role="tab"]').filter({ hasText: /^journal entry$/i }).first().click({ timeout: 5000 }); },
      async () => { await page.locator('button, li[role="tab"], a[role="tab"]').filter({ hasText: /journal entry/i }).first().click({ timeout: 5000 }); },
      async () => { await page.getByText('Journal Entry', { exact: true }).first().click({ timeout: 5000 }); },
      async () => {
        const hit = await page.evaluate(() => {
          for (const el of Array.from(document.querySelectorAll('*'))) {
            if (el.children.length === 0 && el.textContent?.trim() === 'Journal Entry') {
              (el as HTMLElement).click();
              return true;
            }
          }
          return false;
        });
        if (!hit) throw new Error('not found');
      },
    ];
    for (let i = 0; i < strategies.length; i++) {
      try { await strategies[i](); tabClicked = true; tabStrategy = i + 1; break; } catch { /* try next */ }
    }

    if (!tabClicked) {
      console.log(`[dss-workflow] Journal Entry tab not found at ${formUrl.slice(-36)}`);
      return { balanced: null, debit: null, credit: null, error: 'Journal Entry tab not found' };
    }
    console.log(`[dss-workflow] Tab clicked via strategy ${tabStrategy}`);

    // Wait up to 8s for GetTransactionDetails to return data.
    // Handles both: (a) R365 auto-fetches on page load before tab click,
    // (b) XHR only fires after tab click with slow network latency.
    await Promise.race([
      journalReadyPromise,
      page.waitForTimeout(8000),
    ]);

    // Primary: XHR response data
    if (journalFromApi) {
      const { debit, credit } = journalFromApi;
      console.log(`[dss-workflow] Journal from API: debit=${debit} credit=${credit}`);
      return { balanced: Math.abs(debit - credit) < 0.02, debit, credit, error: null };
    }

    // Fallback: read the totals row from the DOM table
    const domTotals = await page.evaluate((): { debit: number; credit: number } | null => {
      const rows = Array.from(document.querySelectorAll('tr, [role="row"]'));
      for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i];
        if (!/total/i.test(row.textContent || '')) continue;
        const nums = Array.from(row.querySelectorAll('td, th, [role="gridcell"], [role="columnheader"]'))
          .map(c => parseFloat((c.textContent || '').replace(/[$,\s]/g, '')))
          .filter(n => !isNaN(n) && n > 0);
        if (nums.length >= 2) return { debit: nums[nums.length - 2], credit: nums[nums.length - 1] };
      }
      return null;
    });

    if (domTotals) {
      console.log(`[dss-workflow] Journal from DOM: debit=${domTotals.debit} credit=${domTotals.credit}`);
      return { balanced: Math.abs(domTotals.debit - domTotals.credit) < 0.02, ...domTotals, error: null };
    }

    return { balanced: null, debit: null, credit: null, error: 'Journal totals not found in API or DOM' };
  } catch (err: any) {
    return { balanced: null, debit: null, credit: null, error: err.message };
  } finally {
    await page.unroute('**/ServiceStack/GetTransactionDetails**', jtdHandler).catch(() => {});
  }
}

// ─── AI summary ───────────────────────────────────────────────────────────────

async function generateSummary(date: string, entries: DSSEntry[]): Promise<string> {
  try {
    const lines = entries.map(e => {
      const journal = e.journalBalanced === null
        ? ' | Journal: unchecked'
        : e.journalBalanced ? ' | Journal: balanced' : ' | Journal: UNBALANCED';
      return `${e.location}: R365 $${e.r365NetSales.toFixed(2)}${journal} [${e.status}]`;
    }).join('\n');

    const clean    = entries.filter(e => e.status === 'clean').length;
    const issues   = entries.length - clean;

    const msg = await anthropic.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 300,
      messages: [{
        role: 'user',
        content: `Daily DSS reconciliation for ${date}. ${clean}/${entries.length} locations clean, ${issues} need review.\n\n${lines}\n\nWrite a 2-sentence executive summary. Lead with any issues, then confirm clean locations. Be direct.`,
      }],
    });

    return (msg.content[0] as any).text || 'Reconciliation complete.';
  } catch {
    const clean = entries.filter(e => e.status === 'clean').length;
    return `${clean}/${entries.length} locations reconciled clean for ${date}. ${entries.length - clean > 0 ? `${entries.length - clean} location(s) require review.` : 'All entries look good.'}`;
  }
}

// ─── Main workflow (streaming) ────────────────────────────────────────────────

export async function* runDSSWorkflow(
  date?: string,
): AsyncGenerator<WorkflowEvent> {
  const targetDate  = date || getYesterdayISO();
  const TOTAL_STEPS = 3;

  yield { type: 'start', message: `DSS reconciliation for ${targetDate}` };

  // ── Step 1: R365 data ──────────────────────────────────────────────────────
  yield { type: 'progress', message: 'Loading R365 data...', step: 1, total: TOTAL_STEPS };

  let r365Rows   = await getR365RowsInRange(targetDate, targetDate);
  let inProgress = r365Rows.filter(r => (r.status || '').toLowerCase().includes('progress'));

  if (inProgress.length === 0) {
    yield { type: 'progress', message: 'No In Progress entries in DB — running fresh R365 sync...', step: 1, total: TOTAL_STEPS };
    try {
      await runScrapeAndStore();
      r365Rows    = await getR365RowsInRange(targetDate, targetDate);
      inProgress  = r365Rows.filter(r => (r.status || '').toLowerCase().includes('progress'));
    } catch (err: any) {
      yield { type: 'error', message: `R365 sync failed: ${err.message}` };
      return;
    }
  }

  if (inProgress.length === 0) {
    const allRows = r365Rows.length > 0 ? r365Rows : await getR365RowsInRange(
      new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10),
      targetDate,
    );
    if (allRows.length === 0) {
      yield { type: 'error', message: `No R365 data found for ${targetDate}. Try syncing R365 first.` };
      return;
    }
    yield { type: 'progress', message: `No In Progress entries for ${targetDate} — all may already be approved.`, step: 1, total: TOTAL_STEPS };
    yield { type: 'complete', summary: { date: targetDate, entries: [], clean: 0, needsReview: 0, aiSummary: `All DSS entries for ${targetDate} are already approved — nothing pending reconciliation.`, runAt: new Date().toISOString() } };
    return;
  }

  yield { type: 'progress', message: `Found ${inProgress.length} In Progress entries`, step: 1, total: TOTAL_STEPS };

  // ── Step 2: Toast API — Net Sales + Expected Deposit per location ─────────────
  yield { type: 'progress', message: 'Fetching Toast data...', step: 2, total: TOTAL_STEPS };

  const businessDate = isoToBusinessDate(targetDate);
  const toastNetMap  = new Map<string, number>();           // location → Toast net sales
  const depositMap   = new Map<string, number>();           // location → expected deposit (Receipt)
  const nonCashMap   = new Map<string, number>();           // location → non-cash tenders (pre-tax)
  const coherenceMap = new Map<string, boolean>();          // location → net ≈ deposit + non-cash

  for (const row of inProgress) {
    const loc  = row.location;
    const guid = RESTAURANTS[loc] ?? null;

    yield { type: 'check_line', location: loc, label: 'start',         value: loc,                    flag: 'info' };
    yield { type: 'check_line', location: loc, label: 'R365 Net Sales', value: `$${row.netSales.toFixed(2)}`, flag: 'info' };

    if (!guid) {
      yield { type: 'check_line', location: loc, label: 'Toast Net Sales', value: 'no mapping', flag: 'info' };
      continue;
    }

    // Net Sales + Expected Deposit from orders + cash entries (one pass)
    try {
      const [orders, cashEntries] = await Promise.all([
        fetchOrders(guid, String(businessDate)),
        fetchCashEntries(guid, String(businessDate)),
      ]);

      // check.amount is the pre-computed Net Sales field from Toast
      // (Gross − Discounts, pre-tax, pre-tip) — matches exactly what Toast UI shows.
      // Also accumulate per-order cash payments with closedDate for session splitting,
      // plus non-cash tenders and tax for the coherence check below.
      let net = 0;
      let totalTax = 0;
      let fullDayCashPayments = 0;
      let nonCashPayments = 0;
      // Build cash payment list, EXCLUDING voided payments. Toast UI's Cash
      // Drawer Report excludes Status=VOIDED rows from "Cash Payments" — we
      // must do the same. Verified 2026-04-24: Islamorada 04/23 had a $36.87
      // voided cash payment; including it threw the deposit off by exactly
      // that amount.
      let totalCashPayments = 0;
      for (const o of orders) {
        if (o.voided || o.deleted) continue;
        for (const c of o.checks) {
          if ((c as any).deleted) continue;
          net     += c.amount    || 0;
          totalTax += (c as any).taxAmount || 0;
          for (const p of (c.payments || [])) {
            if ((p as any).paymentStatus === 'VOIDED') continue;
            if ((p as any).type === 'CASH') {
              totalCashPayments    += (p as any).amount || 0;
              fullDayCashPayments  += (p as any).amount || 0;
            } else {
              nonCashPayments += (p as any).amount || 0;
            }
          }
        }
      }
      net = Math.round(net * 100) / 100;
      toastNetMap.set(loc, net);

      const match = net === row.netSales;
      yield { type: 'check_line', location: loc, label: 'Toast Net Sales', value: `$${net.toFixed(2)}`, flag: 'info' };
      yield { type: 'check_line', location: loc, label: 'Match',           value: match ? '✓ match' : '✗ mismatch', flag: match ? 'ok' : 'warn' };

      // Expected Deposit = day-total cash + day-total entry adjustments.
      //
      // The bank deposit is the SUM of cash from every drawer session for
      // the day — matches Toast UI's "Total" column on the Cash Drawer
      // Report. We previously had a "multi-session split" that only counted
      // the first session when ≥2 CLOSE_OUT_OVERAGE entries existed; that
      // dropped the entire afternoon/evening at busy stores. Verified
      // 2026-04-24 against N Miami Beach 04/22:
      //   $1,618.59 cash + (-$118.59 adjustments) = $1,500.00 ✓
      // (Old multi-session code returned $931 for the same day.)
      const entryAdjustments = cashEntries
        .filter(e => e.type !== 'CASH_COLLECTED')
        .reduce((s, e) => s + (e.amount || 0), 0);
      const expectedDeposit = Math.round((totalCashPayments + entryAdjustments) * 100) / 100;
      depositMap.set(loc, expectedDeposit);
      // Surface the deposit derivation so the reader can audit:
      //   Cash Payments + Cash Adjustments = Expected Deposit
      const adjFmt = entryAdjustments >= 0 ? `+$${entryAdjustments.toFixed(2)}` : `-$${Math.abs(entryAdjustments).toFixed(2)}`;
      yield { type: 'check_line', location: loc, label: 'Cash Payments',     value: `$${totalCashPayments.toFixed(2)}`, flag: 'info' };
      yield { type: 'check_line', location: loc, label: 'Cash Adjustments',  value: adjFmt, flag: 'info' };
      yield { type: 'check_line', location: loc, label: 'Expected Deposit',  value: `$${expectedDeposit.toFixed(2)}`, flag: 'info' };

      // Non-cash tenders (tax-adjusted to pre-tax scale to match net sales).
      // non-cash payments from Toast include tax; net sales don't.
      // Adjust: nonCashNet = nonCashPayments × (net / (net + tax)).
      const grossTotal = fullDayCashPayments + nonCashPayments;
      const netToGrossRatio = net > 0 && grossTotal > 0
        ? net / (net + totalTax)
        : 1;
      const nonCashNet = Math.round(nonCashPayments * netToGrossRatio * 100) / 100;
      nonCashMap.set(loc, nonCashNet);

      // Coherence: net ≈ full-day cash deposit + non-cash (pre-tax).
      // entryAdjustments is the same sum that drives Expected Deposit above.
      const fullDayDeposit = Math.round((fullDayCashPayments + entryAdjustments) * 100) / 100;
      const coherenceDiff  = Math.abs(net - fullDayDeposit - nonCashNet);
      const coherenceTol   = Math.max(20, net * 0.08);   // 8% or $20, whichever larger
      const coherenceOk    = coherenceDiff <= coherenceTol;
      coherenceMap.set(loc, coherenceOk);
      // Always emit the coherence proof — Carlos asked "show me the gap to
      // prove $275 is right." On a clean day the line should read ✓ and the
      // variance is small. On a problem day the variance flags exactly how
      // much money is unaccounted for (cash tip-outs, comps, gift cards,
      // service charges, etc.).
      const variance = (net - fullDayDeposit - nonCashNet);
      const varFmt = variance >= 0 ? `+$${variance.toFixed(2)}` : `-$${Math.abs(variance).toFixed(2)}`;
      yield { type: 'check_line', location: loc, label: 'Non-cash (pre-tax)', value: `$${nonCashNet.toFixed(2)}`, flag: 'info' };
      yield { type: 'check_line', location: loc, label: 'Coherence',
        value: `Net $${net.toFixed(2)} = Dep $${fullDayDeposit.toFixed(2)} + Non-cash $${nonCashNet.toFixed(2)} (var ${varFmt}, tol $${coherenceTol.toFixed(0)})`,
        flag: coherenceOk ? 'ok' : 'warn' };

    } catch (err: any) {
      yield { type: 'check_line', location: loc, label: 'Toast Net Sales',  value: 'API error', flag: 'warn' };
      yield { type: 'check_line', location: loc, label: 'Cash Sales', value: 'API error', flag: 'warn' };
    }
  }

  // ── Step 3: Browser — Journal Entry check per location ────────────────────────
  yield { type: 'progress', message: 'Launching browser...', step: 3, total: TOTAL_STEPS };

  const journalMap = new Map<string, JournalResult>();

  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
  }).catch(() => null);

  if (browser) {
    const bCtx  = await browser.newContext({
      viewport:  { width: 1440, height: 900 },
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    });
    const page = await bCtx.newPage();

    try {
      yield { type: 'progress', message: 'Logging in to R365...', step: 3, total: TOTAL_STEPS };
      await r365Login(page);

      yield { type: 'progress', message: 'Intercepting DSS API for form URLs...', step: 3, total: TOTAL_STEPS };
      const formUrls = await getDSSFormUrls(page, targetDate);
      console.log(`[dss-workflow] Step 3: ${formUrls.size} direct form URLs found`);

      for (const row of inProgress) {
        const loc     = row.location;
        const formUrl = formUrls.get(loc);

        yield { type: 'progress', message: `Checking Journal Entry: ${loc}`, step: 3, total: TOTAL_STEPS };

        let jr: JournalResult;
        if (formUrl) {
          jr = await checkJournalEntryDirect(page, formUrl);
        } else {
          jr = { balanced: null, debit: null, credit: null, error: 'No form URL — location not found in DSS list' };
        }
        journalMap.set(loc, jr);

        if (jr.balanced !== null) {
          const jStr = jr.balanced
            ? `Balanced   D: $${jr.debit?.toFixed(2)}  C: $${jr.credit?.toFixed(2)}`
            : `UNBALANCED   D: $${jr.debit?.toFixed(2)}  C: $${jr.credit?.toFixed(2)}`;
          yield { type: 'check_line', location: loc, label: 'Journal Entry', value: jStr, flag: jr.balanced ? 'ok' : 'warn' };
        } else {
          yield { type: 'check_line', location: loc, label: 'Journal Entry', value: jr.error || 'not checked', flag: 'info' };
        }

        console.log(`[dss-workflow] Journal ${loc}: balanced=${jr.balanced} error=${jr.error ?? 'none'}`);
      }
    } catch (err: any) {
      yield { type: 'progress', message: `Journal check error: ${err.message}`, step: 3, total: TOTAL_STEPS };
      // Fill missing entries so status lines still render
      for (const row of inProgress) {
        if (!journalMap.has(row.location)) {
          journalMap.set(row.location, { balanced: null, debit: null, credit: null, error: err.message });
          yield { type: 'check_line', location: row.location, label: 'Journal Entry', value: 'not checked', flag: 'info' };
        }
      }
    } finally {
      await browser.close();
    }
  } else {
    yield { type: 'progress', message: 'Browser unavailable — proceeding without Journal Entry check', step: 3, total: TOTAL_STEPS };
    for (const row of inProgress) {
      journalMap.set(row.location, { balanced: null, debit: null, credit: null, error: 'Browser unavailable' });
      yield { type: 'check_line', location: row.location, label: 'Journal Entry', value: 'not checked', flag: 'info' };
    }
  }

  // ── Step 3: Assemble entries from browser results ────────────────────────────
  yield { type: 'progress', message: 'Assembling results...', step: 3, total: TOTAL_STEPS };

  const entries: DSSEntry[] = [];

  for (const row of inProgress) {
    const loc         = row.location;
    const journal     = journalMap.get(loc) ?? { balanced: null, debit: null, credit: null, error: 'Not checked' };
    const toastNet    = toastNetMap.get(loc) ?? null;
    const deposit     = depositMap.get(loc) ?? null;
    const nonCash     = nonCashMap.get(loc) ?? null;
    const coherenceOk = coherenceMap.get(loc) ?? null;
    const netMatch    = toastNet !== null ? toastNet === row.netSales : null;

    const flags: string[] = [];
    if (netMatch === false && toastNet !== null) {
      const diff = toastNet - row.netSales;
      const dir  = diff > 0 ? `R365 short by $${diff.toFixed(2)}` : `R365 over by $${Math.abs(diff).toFixed(2)}`;
      flags.push(`${dir} — likely R365 sync glitch, late order, or manual edit (Toast $${toastNet.toFixed(2)} vs R365 $${row.netSales.toFixed(2)})`);
    }
    if (journal.balanced === false)
      flags.push(`Journal unbalanced by $${Math.abs((journal.debit ?? 0) - (journal.credit ?? 0)).toFixed(2)} (D $${journal.debit?.toFixed(2)} vs C $${journal.credit?.toFixed(2)}) — R365 internal accounting error, do not approve`);
    if (journal.balanced === true && coherenceOk === false && toastNet !== null && deposit !== null && nonCash !== null) {
      const variance = Math.abs(toastNet - deposit - nonCash);
      flags.push(`$${variance.toFixed(2)} unaccounted in Toast — likely cash tip-outs from drawer, gift-card sales, or service charges not in deposit/non-cash buckets (Net $${toastNet.toFixed(2)} ≠ Dep $${deposit.toFixed(2)} + Non-cash $${nonCash.toFixed(2)})`);
    }

    let status: DSSStatus;
    if      (flags.length === 0)           status = 'clean';
    else if (journal.balanced === false)   status = 'journal_unbalanced';
    else if (netMatch === false)           status = 'net_mismatch';
    else                                   status = 'needs_review';

    yield { type: 'check_line', location: loc, label: 'status', value: status, flag: status === 'clean' ? 'ok' : 'warn' };

    const entry: DSSEntry = {
      location:        loc,
      date:            row.date,
      r365NetSales:    Math.round(row.netSales * 100) / 100,
      toastNetSales:   toastNet,
      netSalesMatch:   netMatch,
      depositEntered:  deposit,
      toastNonCash:    nonCash,
      coherenceOk,
      overShort:       Math.round((row.overShort || 0) * 100) / 100,
      totalDeposit:    Math.round((row.totalDeposit || 0) * 100) / 100,
      debitTotal:      journal.debit,
      creditTotal:     journal.credit,
      journalBalanced: journal.balanced,
      status,
      flags,
    };
    entries.push(entry);
    yield { type: 'entry', entry };
  }

  // Sort: issues first, then alphabetical
  entries.sort((a, b) => {
    if (a.status === 'clean' && b.status !== 'clean') return 1;
    if (a.status !== 'clean' && b.status === 'clean') return -1;
    return a.location.localeCompare(b.location);
  });

  const aiSummary   = await generateSummary(targetDate, entries);
  const clean       = entries.filter(e => e.status === 'clean').length;
  const needsReview = entries.length - clean;

  yield { type: 'complete', summary: { date: targetDate, entries, clean, needsReview, aiSummary, runAt: new Date().toISOString() } };
}
