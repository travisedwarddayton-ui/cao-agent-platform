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

interface JournalResult {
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

async function r365Login(page: Page): Promise<void> {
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
  action:      'click' | 'click_at' | 'dblclick_at' | 'js_click' | 'js_click_text' | 'press_key' | 'fill' | 'wait' | 'scroll_down' | 'done' | 'fail';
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
  click_at       → Direct mouse click at pixel coordinates x,y
  dblclick_at    → Double-click at pixel coordinates x,y — USE THIS if single click only selects (turns blue) but doesn't open
  js_click       → JavaScript document.querySelector(selector).click()
  js_click_text  → Find element by text content and click it: searches all elements for text match
  press_key      → Press a keyboard key (e.g. "Enter", "Tab", "Escape")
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
              action:      { type: 'string', enum: ['click','click_at','dblclick_at','js_click','js_click_text','press_key','fill','wait','scroll_down','done','fail'] },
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

      case 'click_at':
        if (action.x == null || action.y == null) { steps.push('  → missing x/y coordinates'); break; }
        try {
          await page.mouse.click(action.x, action.y);
          await page.waitForTimeout(1500);
        } catch (err: any) {
          steps.push(`  → click_at failed: ${err.message.split('\n')[0]}`);
        }
        break;

      case 'dblclick_at':
        if (action.x == null || action.y == null) { steps.push('  → missing x/y coordinates'); break; }
        try {
          await page.mouse.dblclick(action.x, action.y);
          await page.waitForTimeout(2000);
        } catch (err: any) {
          steps.push(`  → dblclick_at failed: ${err.message.split('\n')[0]}`);
        }
        break;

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

async function getDSSFormUrls(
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
  let gridBodies: string[] = [];
  const gridRouteHandler = async (route: any) => {
    try {
      const resp = await route.fetch();
      const text: string = await resp.text();
      gridBodies.push(text);
      const uuids = [...new Set(text.match(uuidRe) || [])];
      console.log(`[r365-grid] status=${resp.status()} len=${text.length} uuids=${uuids.length} preview=${text.slice(0, 500).replace(/\s+/g, ' ')}`);
      await route.fulfill({ response: resp });
    } catch (e: any) {
      console.log(`[r365-grid-err] ${e.message}`);
      await route.continue();
    }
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

// ─── Playwright: Save (approve) DSS entries ───────────────────────────────────

export async function approveDSSEntries(
  date:            string,
  locations:       string[],
  depositAmounts?: Record<string, number>,  // Expected Deposit per location from Toast
): Promise<{ saved: string[]; failed: string[] }> {
  const saved:  string[] = [];
  const failed: string[] = [];

  // Get direct form URLs so we don't have to click the shadow-DOM grid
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
    console.log('[dss-workflow] Logged in for approval flow');

    const formUrls = await getDSSFormUrls(page, date);

    for (const location of locations) {
      const deposit = depositAmounts?.[location] ?? null;
      const formUrl = formUrls.get(location);

      if (formUrl) {
        await page.goto(formUrl, { waitUntil: 'commit', timeout: 60_000 });
        await page.waitForTimeout(3000);
      } else {
        await page.goto(LEGACY_DSS_URL, { waitUntil: 'commit', timeout: 60000 });
        await page.waitForTimeout(3000);
      }

      // Type the Expected Deposit into R365's Deposit #1 Total field, then
      // click Approve. We always type, even if R365 already has a value:
      //   - If R365 auto-populated the right number → we type the same value, no harm.
      //   - If R365 left it $0 (some stores don't auto-populate) → we fix it.
      //   - If R365 has a stale/wrong value → ours (verified vs Toast Cash
      //     Drawer Report) replaces it.
      // This caller's `depositAmounts` map carries the value from the
      // workflow's Step-2 calculation (cash payments captured + close-out
      // adjustments — matches Toast UI's Total Expected Deposit within $0–$0.16
      // across Tampa / N Miami Beach / Islamorada verified 2026-04-24).
      //
      // History: morning of 2026-04-24 we removed the typing on the
      // assumption that R365's own Toast sync populated the field everywhere
      // (true for Islamorada). Bird Road 04/22 demo proved it isn't true
      // chain-wide — approval went through with $0 deposit, leaving books
      // wrong. Re-introduced with the now-accurate value.
      const depositInstruction = deposit != null
        ? `First click the "Deposit" tab. In the Deposit #1 Total field, clear any existing value and type "${deposit.toFixed(2)}". Then `
        : '';

      const task = formUrl
        ? `You are on the R365 Daily Sales Summary form for ${location} (${date}). ` +
          depositInstruction +
          `click the "Approve ▾" dropdown button at the top of the form and select "Approve". ` +
          `If a confirmation dialog appears, confirm it. ` +
          `Return done with result: { "saved": true } once approved.`
        : `You are on the R365 Daily Sales Summary list page. ` +
          `Find the row for location "${location}" with date ${date} and open the form. ` +
          depositInstruction +
          `click the "Approve ▾" dropdown and select "Approve". Confirm any dialog. ` +
          `Return done with result: { "saved": true } once approved.`;

      const outcome = await runAutonomousBrowserTask(page, task, formUrl ? 12 : 20);

      if (outcome.success) {
        saved.push(location);
        console.log(`[dss-workflow] Approved DSS for ${location} (deposit typed: ${deposit != null ? '$' + deposit.toFixed(2) : 'none'})`);
      } else {
        failed.push(location);
        console.error(`[dss-workflow] Failed to approve ${location}: ${outcome.error}`);
        console.error(`[dss-workflow] Steps: ${outcome.steps.join(' | ')}`);
      }
    }
  } finally {
    await browser.close();
  }

  return { saved, failed };
}

// ─── Direct Playwright journal entry check (no vision loop) ──────────────────
// The R365 DSS form layout is consistent — Journal Entry is always the last tab.
// We navigate directly to the form URL (obtained via API intercept), click the
// tab by text, and read debit/credit either from the XHR response or the DOM.

async function checkJournalEntryDirect(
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
      try { body = JSON.parse(text); } catch { await route.fulfill({ response: resp }); return; }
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
      await route.fulfill({ response: resp });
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
