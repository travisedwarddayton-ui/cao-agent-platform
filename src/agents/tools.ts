// Anthropic tool definitions + executors for all agents
// Every tool here is a real function call — no string stubs.

import type { Tool } from '@anthropic-ai/sdk/resources/messages.js';
import { getLocationRanking, getTopItems, getRevenueTrend } from '../toast/schema.js';
import { searchOrders } from '../toast/embeddings.js';
import { searchR365 } from '../r365/embeddings.js';
import { searchSimilarEmails } from '../graph/embeddings.js';
import { getRecentR365Rows, getR365RowsInRange } from '../r365/store.js';
import { ingestAllLocations, todayBusinessDate } from '../toast/ingest.js';
import { runReconciliation } from '../reconciliation/engine.js';
import {
  listProposals as listWininProposals,
  getProposal as getWininProposal,
  summarizeDay as summarizeWininDay,
  type WininDepositStatus,
} from '../winin/store.js';
import {
  listItems as listComplianceItems,
  listUpcomingDeadlines as listComplianceDeadlines,
  getLatestDigest as getLatestComplianceDigest,
  lastFetchPerSource as complianceLastFetches,
} from '../compliance/store.js';
import { COMPLIANCE_SOURCES } from '../compliance/sources.js';
import type { ComplianceSeverity } from '../compliance/types.js';

// Per-bakery accessors — give chat agents direct read access to the
// per-bakery Mongo collections (labor, cash, employees, jobs, info, r365).
import {
  laborCol, liveShifts, sumLaborByDay, eachBakeryLocation,
} from '../bakery/labor_store.js';
import { employeesCol, employeeByGuid }     from '../bakery/employees_store.js';
import { jobsCol, jobByGuid }               from '../bakery/jobs_store.js';
import { cashCol }                          from '../bakery/cash_store.js';
import { getInfo }                          from '../bakery/info_store.js';
import { getR365ForLocation }               from '../bakery/r365_store.js';
import { RESTAURANTS }                      from '../toast/client.js';
import { getDataFreshness }                 from './freshness.js';
import { cacheGet, cacheSet, TTL }          from '../cache.js';

/** Cache wrapper for deterministic, poll-fed read tools. Underlying compute
 *  fires only on cache miss. TTLs are aligned with poller cadence so the
 *  agent's first parallel tool batch in a chat turn is mostly cache hits
 *  during the same business minute / hour. */
async function cached<T>(key: string, ttlMs: number, compute: () => Promise<T>): Promise<T> {
  const hit = cacheGet(key);
  if (hit !== null) return hit;
  const result = await compute();
  cacheSet(key, result, ttlMs);
  return result;
}

// ─── Tool schemas ─────────────────────────────────────────────────────────────

export const TOAST_TOOLS: Tool[] = [
  {
    name: 'search_toast_orders',
    description: 'PRIMARY tool for Toast questions. Hybrid RAG: semantic search across Toast POS orders + optional structured filters (date range, location). One round-trip retrieval — no per-bakery scatter. Use for almost every Toast question: chain-wide ranking, location performance, revenue trends, dayparts, item performance, "busy Saturday mornings", "high-tip dine-in", "slow Mondays at Kendall". Returns each matching order: location, businessDate (YYYYMMDD), revenue, items[]. Pass dateFrom/dateTo to scope; default topK=100 is enough for chain-wide charts over a week.',
    input_schema: {
      type: 'object' as const,
      properties: {
        query:    { type: 'string', description: 'Natural language description of what you want to retrieve' },
        topK:     { type: 'number', description: 'Max rows to return. Default 100, max 500. Bump this for chain-wide multi-week charts.' },
        dateFrom: { type: 'number', description: 'Optional inclusive lower bound, YYYYMMDD integer (e.g. 20260501). Use this to scope time windows.' },
        dateTo:   { type: 'number', description: 'Optional inclusive upper bound, YYYYMMDD integer (e.g. 20260508).' },
        location: { type: 'string', description: 'Optional exact canonical location name (e.g. "Islamorada", "Bird Road").' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_location_ranking',
    description: 'Get all 15 CAO Bakery locations ranked by revenue for a date range. Returns revenue, orders, avg check, tips per location.',
    input_schema: {
      type: 'object' as const,
      properties: {
        startDate: { type: 'number', description: 'Start date as YYYYMMDD integer (e.g. 20260406)' },
        endDate:   { type: 'number', description: 'End date as YYYYMMDD integer (e.g. 20260413)' },
      },
      required: ['startDate', 'endDate'],
    },
  },
  {
    name: 'get_top_items',
    description: 'Get the top selling menu items across all locations for a date range.',
    input_schema: {
      type: 'object' as const,
      properties: {
        startDate: { type: 'number', description: 'Start date as YYYYMMDD integer' },
        endDate:   { type: 'number', description: 'End date as YYYYMMDD integer' },
        limit:     { type: 'number', description: 'Number of items to return (default 15)' },
      },
      required: ['startDate', 'endDate'],
    },
  },
  {
    name: 'get_revenue_trend',
    description: 'Get day-by-day revenue and order count trend for the chain.',
    input_schema: {
      type: 'object' as const,
      properties: {
        startDate: { type: 'number', description: 'Start date as YYYYMMDD integer' },
        endDate:   { type: 'number', description: 'End date as YYYYMMDD integer' },
      },
      required: ['startDate', 'endDate'],
    },
  },
];

export const R365_TOOLS: Tool[] = [
  {
    name: 'search_r365',
    description: 'PRIMARY tool for R365 / Finance / Labor questions. Hybrid RAG: semantic search across R365 daily summaries + optional structured filters (date range, location). One round-trip retrieval — no per-bakery scatter. Use for almost every R365 question: cash reconciliation, P&L, paidout analysis, over/short, labor cost %, guest count, "approved vs in-progress days", chain-wide rollups, single-location deep-dives. Returns each matching day: location, date (YYYY-MM-DD), netSales, laborCost, laborPct, guestCount, paidoutTotal, overShort. Pass dateFrom/dateTo to scope; default topK=100 covers a 1-week chain-wide chart.',
    input_schema: {
      type: 'object' as const,
      properties: {
        query:    { type: 'string', description: 'Natural language description of what you want to retrieve' },
        topK:     { type: 'number', description: 'Max rows to return. Default 100, max 500. 119 covers 17 locations × 7 days; bump for multi-week.' },
        dateFrom: { type: 'string', description: 'Optional inclusive lower bound, ISO YYYY-MM-DD (e.g. "2026-05-01").' },
        dateTo:   { type: 'string', description: 'Optional inclusive upper bound, ISO YYYY-MM-DD (e.g. "2026-05-08").' },
        location: { type: 'string', description: 'Optional exact canonical location name (e.g. "Islamorada", "Bird Road").' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_r365_window',
    description: 'Get R365 aggregated totals (net sales, labor cost, labor %, guest count, paidout, over/short) per location for a specific date window. Paidout reduces expected deposit — use for cash reconciliation.',
    input_schema: {
      type: 'object' as const,
      properties: {
        startDate: { type: 'string', description: 'Start date as YYYY-MM-DD' },
        endDate:   { type: 'string', description: 'End date as YYYY-MM-DD' },
      },
      required: ['startDate', 'endDate'],
    },
  },
];

export const RECON_TOOLS: Tool[] = [
  {
    name: 'get_reconciliation',
    description: 'Match Toast POS revenue against R365 net sales per location per day. Returns matched, discrepancy, r365_pending, missing_r365, and missing_toast records with per-location match rates and largest deltas. Use to find revenue gaps, detect cash discrepancies, or verify that R365 books match Toast POS. Toast history may not extend as far back as R365 — missing_toast records are expected for pre-Toast dates.',
    input_schema: {
      type: 'object' as const,
      properties: {
        days: { type: 'number', description: 'Number of days to look back (default 7, max 365)' },
      },
      required: [],
    },
  },
];

export const WININ_TOOLS: Tool[] = [
  {
    name: 'list_winin_deposits',
    description: 'List Winin deposit proposals from the Sportsbook Finance ledger. Filter by status (pending/approved/rejected/executed/failed), amount, phone, or date range. Returns up to `limit` rows sorted newest-first. Use this to show Carlos the current queue or investigate a specific customer. Approvals/rejections must go through the dashboard UI — this tool is read-only.',
    input_schema: {
      type: 'object' as const,
      properties: {
        status:    {
          type: 'string',
          description: 'Comma-separated list of statuses to include. Valid values: pending, approved, rejected, executed, failed. Omit for all statuses.',
        },
        limit:     { type: 'number', description: 'Max rows to return (default 50, max 500)' },
        phone:     { type: 'string', description: 'Digits-only exact phone match to pull a customer\'s history' },
        minAmount: { type: 'number', description: 'Only return deposits with amount >= this value (USD)' },
        since:     { type: 'string', description: 'ISO date-time; only rows where createdAt >= since' },
        until:     { type: 'string', description: 'ISO date-time; only rows where createdAt < until' },
      },
      required: [],
    },
  },
  {
    name: 'get_winin_deposit',
    description: 'Fetch a single Winin deposit proposal by its ID. Returns the full record including extracted email fields, IWCS wallet lookup, match verdict, status history, and execution result when available.',
    input_schema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', description: 'Deposit ID (e.g. "winin-em-0001"). IDs are returned by list_winin_deposits.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'summarize_winin_deposits_today',
    description: 'Aggregate summary of today\'s Winin deposit activity: counts by status, total approved/executed amount, match rate, mismatch rate, phone-not-found rate, high-value pending rows, recent mismatches. Use this for a quick ledger snapshot when Carlos opens the tile.',
    input_schema: {
      type: 'object' as const,
      properties: {
        date: { type: 'string', description: 'ISO date (YYYY-MM-DD) to summarize. Defaults to today.' },
      },
      required: [],
    },
  },
];

export const BAKERY_TOOLS: Tool[] = [
  {
    name: 'list_clocked_in',
    description: 'List employees currently clocked in (their shift outDate is null) across one or all bakeries. Returns name, location, role/job title, in-time, hours-so-far, hourly wage, and labor-cost accrued during the shift. Use to answer "who is on the clock right now at X" or "how many staff are working chain-wide right now". Live data — refreshed every 3 minutes during business hours.',
    input_schema: {
      type: 'object' as const,
      properties: {
        location: { type: 'string', description: 'Bakery name (e.g. "Hollywood", "Bird Road"). Omit to scan all 15 stores.' },
      },
      required: [],
    },
  },
  {
    name: 'get_labor_by_role',
    description: 'Aggregate Toast Time labor cost + hours grouped by job title (Cashier, Baker, Manager, …) for one bakery in a date range. Use to answer "where is the labor budget going" or "how much do we spend on prep vs front-of-house at Hollywood". Returns rows sorted by cost descending.',
    input_schema: {
      type: 'object' as const,
      properties: {
        location:  { type: 'string', description: 'Bakery name' },
        startDate: { type: 'string', description: 'YYYYMMDD start business date' },
        endDate:   { type: 'string', description: 'YYYYMMDD end business date (inclusive)' },
      },
      required: ['location', 'startDate', 'endDate'],
    },
  },
  {
    name: 'get_employee_shifts',
    description: 'Shift history for a specific employee at one bakery. Returns the last N shifts with dates, hours worked, role title, and wage. Use to answer "show me Maria Rodriguez\'s recent shifts at Coral Way" or "how many hours did John work this week".',
    input_schema: {
      type: 'object' as const,
      properties: {
        location:     { type: 'string', description: 'Bakery name' },
        employeeName: { type: 'string', description: 'First/last name fragment, case-insensitive substring match' },
        limit:        { type: 'number', description: 'Max shifts to return (default 20, max 200)' },
      },
      required: ['location', 'employeeName'],
    },
  },
  {
    name: 'list_employees',
    description: 'Search the per-bakery employee directory. Returns name, email, and job titles. Use to answer "who works at Hollywood" or "find John Smith". Note: same person at multiple stores has separate Toast guids per store — search both stores to find them all.',
    input_schema: {
      type: 'object' as const,
      properties: {
        location: { type: 'string', description: 'Bakery name. Omit to search across all 15 stores (slower).' },
        query:    { type: 'string', description: 'Name fragment, case-insensitive. Omit for full directory.' },
        limit:    { type: 'number', description: 'Max results (default 50, max 500)' },
      },
      required: [],
    },
  },
  {
    name: 'get_cash_anomalies',
    description: 'Cash-management entries for a bakery in a date range — drawer close-out overage/shortage, paid-outs (cash withdrawals from drawer), paid-ins, no-sales. Use to audit cash control. Skips routine CASH_COLLECTED entries unless explicitly requested.',
    input_schema: {
      type: 'object' as const,
      properties: {
        location:   { type: 'string', description: 'Bakery name' },
        startDate:  { type: 'string', description: 'YYYYMMDD start' },
        endDate:    { type: 'string', description: 'YYYYMMDD end (inclusive)' },
        types:      { type: 'string', description: 'Comma-separated entry types (e.g. "CLOSE_OUT_OVERAGE,PAID_OUT"). Omit for all non-CASH_COLLECTED.' },
        minAmount:  { type: 'number', description: 'Only entries with abs(amount) >= this value. Default 0.' },
      },
      required: ['location', 'startDate', 'endDate'],
    },
  },
  {
    name: 'get_bakery_info',
    description: 'Restaurant metadata for one bakery: full street address, timezone, currency, first-business-date, management group. Use to answer "what timezone is Tampa in", "give me Hollywood\'s address", or "when did this store open".',
    input_schema: {
      type: 'object' as const,
      properties: {
        location: { type: 'string', description: 'Bakery name' },
      },
      required: ['location'],
    },
  },
  {
    name: 'get_r365_for_bakery',
    description: 'Per-bakery R365 day-sales rows in an ISO date range. Returns per-day netSales, totalDeposit, overShort, status, guestCount. We have ~6 years of history per store (since ~2020). Use for single-store deep-dives, year-over-year comparisons, or trend analysis.',
    input_schema: {
      type: 'object' as const,
      properties: {
        location:  { type: 'string', description: 'Bakery name' },
        startDate: { type: 'string', description: 'YYYY-MM-DD start (ISO)' },
        endDate:   { type: 'string', description: 'YYYY-MM-DD end (ISO, inclusive)' },
        limit:     { type: 'number', description: 'Max rows (default 90, max 1000)' },
      },
      required: ['location', 'startDate', 'endDate'],
    },
  },
  {
    name: 'compute_splh',
    description: 'Sales-Per-Labor-Hour (SPLH) for one bakery in a date range. Computed as (Toast revenue) / (Toast labor hours). The canonical restaurant productivity metric — target varies but cafes often aim for $80–150/hour. Returns SPLH plus the underlying revenue and hours so the agent can sanity-check.',
    input_schema: {
      type: 'object' as const,
      properties: {
        location:  { type: 'string', description: 'Bakery name' },
        startDate: { type: 'string', description: 'YYYYMMDD start business date' },
        endDate:   { type: 'string', description: 'YYYYMMDD end business date (inclusive)' },
      },
      required: ['location', 'startDate', 'endDate'],
    },
  },
];

export const COMPLIANCE_TOOLS: Tool[] = [
  {
    name: 'list_compliance_items',
    description: 'List Sportsbook regulatory news items the crawler has captured. Filter by jurisdiction (PR, US, INDUSTRY, OTHER), severity (critical, high, medium, low, info), source, or first-seen date. Returns newest-first. Use this to answer "what new compliance news this week", "any FinCEN updates", "anything critical I missed".',
    input_schema: {
      type: 'object' as const,
      properties: {
        jurisdiction:    { type: 'string', description: 'Filter to a single jurisdiction: PR | US | INDUSTRY | OTHER' },
        severity:        { type: 'string', description: 'Comma-separated list of severities: critical, high, medium, low, info. Omit for all.' },
        sourceId:        { type: 'string', description: 'Filter to a single source id (prgc, hacienda-pr, fincen-news, irs-news, aga-news, sbc-americas)' },
        actionableOnly:  { type: 'boolean', description: 'When true, return only items the LLM extractor flagged as actionable for a PR sportsbook operator.' },
        sinceDays:       { type: 'number', description: 'Only items first seen in the last N days (default 7).' },
        limit:           { type: 'number', description: 'Max items (default 25, max 100).' },
      },
      required: [],
    },
  },
  {
    name: 'list_compliance_deadlines',
    description: 'List upcoming regulatory deadlines extracted from compliance items. Sorted soonest-first. By default returns deadlines within 90 days, including overdue ones (so Carlos sees what he might have missed). Use this to answer "what deadlines this week/month", "anything overdue", "next license renewal".',
    input_schema: {
      type: 'object' as const,
      properties: {
        withinDays:      { type: 'number', description: 'Time horizon in days (default 90).' },
        includeOverdue:  { type: 'boolean', description: 'Include deadlines that have already passed (default true).' },
      },
      required: [],
    },
  },
  {
    name: 'get_compliance_digest',
    description: 'Fetch the latest persisted compliance digest — the daily briefing the Compliance tile shows at the top. Includes a one-paragraph briefing, top new items, upcoming deadlines, and counts. Use this to give Carlos a fast orientation on tile open.',
    input_schema: { type: 'object' as const, properties: {}, required: [] },
  },
  {
    name: 'list_compliance_sources',
    description: 'List the configured compliance sources and their last-fetch status. Use this to answer "where does this come from", "when was X last refreshed", "is anything failing".',
    input_schema: { type: 'object' as const, properties: {}, required: [] },
  },
];

export const FRESHNESS_TOOLS: Tool[] = [
  {
    name: 'get_data_freshness',
    description:
      'Live freshness probe for every data source the agent reads from: Toast POS (latest businessDate + count), R365 (latest reportDate + savedAt + days pending review + a sample of pending location/date pairs), reconciliation (last DSS approval attempt + currently-pending count + failed-in-last-24h), and email accounts (total + how many need reauth + which addresses + last successful refresh). ' +
      'CALL THIS IN PARALLEL WITH YOUR FIRST DATA QUERIES on every new conversation, and any time the user challenges a numeric claim. Use the result to: (a) disclose data age in your answer (e.g. "R365 last imported yesterday at 11pm; 6 days unposted"), (b) skip stale paths, (c) surface broken pipes (e.g. "two email accounts need reconnect"). ' +
      'Each section may return { error: "..." } if its backend probe failed — that means the freshness signal itself is unreliable; say so explicitly rather than treating absence as freshness.',
    input_schema: { type: 'object' as const, properties: {}, required: [] },
  },
];

export const EMAIL_TOOLS: Tool[] = [
  {
    name: 'search_emails',
    description: 'Semantic search across all emails using natural language. Use for queries like "supplier invoices past due", "maintenance requests at Kendall", "contracts expiring", "HR complaints", "health inspection notices".',
    input_schema: {
      type: 'object' as const,
      properties: {
        query:  { type: 'string', description: 'Natural language search query' },
        topK:   { type: 'number', description: 'Number of results to return (default 10)' },
        userId: { type: 'string', description: 'User ID to scope the search (injected automatically)' },
      },
      required: ['query'],
    },
  },
];

// Per-agent tool sets
//
// FRESHNESS_TOOLS is attached to every data-bearing agent so they can ground
// every numeric answer in disclosed data age. Pure-chat agents (sportsbook-
// marketing, property-*, fitness-*) intentionally don't get it — they have
// no numeric claims to ground.
export const AGENT_TOOLS: Record<string, Tool[]> = {
  // ── Bakery LOB — every bakery agent gets BAKERY_TOOLS so chat has total
  //    information awareness over the per-bakery Mongo collections (labor,
  //    cash, employees, jobs, info, r365). Existing Toast / R365 / Recon /
  //    Email tools cover graph queries + cross-LOB reads.
  'bakery':                    [...FRESHNESS_TOOLS, ...TOAST_TOOLS, ...R365_TOOLS, ...RECON_TOOLS, ...EMAIL_TOOLS, ...BAKERY_TOOLS],
  'bakery-sales':              [...FRESHNESS_TOOLS, TOAST_TOOLS[1], TOAST_TOOLS[3], TOAST_TOOLS[0], ...BAKERY_TOOLS],
  'bakery-menu':               [...FRESHNESS_TOOLS, TOAST_TOOLS[2], TOAST_TOOLS[0], ...BAKERY_TOOLS],
  'bakery-labor':              [...FRESHNESS_TOOLS, ...R365_TOOLS, ...BAKERY_TOOLS],
  'bakery-finance':            [...FRESHNESS_TOOLS, ...R365_TOOLS, ...RECON_TOOLS, ...BAKERY_TOOLS],
  'bakery-reconciliation':     [],  // dashboard-driven workflow — no LLM tools needed

  // ── Cross-LOB ───────────────────────────────────────────────────────────────
  'executive':         [...FRESHNESS_TOOLS, ...TOAST_TOOLS, ...R365_TOOLS, ...RECON_TOOLS, ...EMAIL_TOOLS, ...BAKERY_TOOLS],
  'assistant':         [...FRESHNESS_TOOLS, ...TOAST_TOOLS, ...R365_TOOLS, ...RECON_TOOLS, ...EMAIL_TOOLS, ...BAKERY_TOOLS],

  // ── Sportsbook LOB ──────────────────────────────────────────────────────────
  'sportsbook':            [...FRESHNESS_TOOLS, ...WININ_TOOLS, ...COMPLIANCE_TOOLS],
  'sportsbook-finance':    [...FRESHNESS_TOOLS, ...WININ_TOOLS],
  'sportsbook-compliance': [...FRESHNESS_TOOLS, ...COMPLIANCE_TOOLS],
  'sportsbook-marketing':  [],

  // ── Property LOB ────────────────────────────────────────────────────────────
  'property':          [],
  'property-finance':  [],
  'property-ops':      [],
  'property-leasing':  [],

  // ── Fitness LOB ─────────────────────────────────────────────────────────────
  'fitness':           [],
  'fitness-finance':   [],
  'fitness-ops':       [],
  'fitness-marketing': [],
};

// ─── Tool executor ────────────────────────────────────────────────────────────

/**
 * Execute a tool call by name, route to the real function.
 * userId is needed for email search scoping.
 */
export async function executeTool(
  name: string,
  input: Record<string, any>,
  userId?: string,
): Promise<any> {
  switch (name) {

    case 'get_data_freshness': {
      return getDataFreshness();
    }

    case 'search_toast_orders': {
      const results = await searchOrders(input.query, {
        topK:     input.topK,
        dateFrom: input.dateFrom != null ? Number(input.dateFrom) : undefined,
        dateTo:   input.dateTo   != null ? Number(input.dateTo)   : undefined,
        location: typeof input.location === 'string' ? input.location : undefined,
      });
      return { results, count: results.length };
    }

    case 'get_location_ranking': return cached(
      `tool:get_location_ranking:${input.startDate}:${input.endDate}`,
      TTL.TOAST_3MIN,
      async () => {
      let rows = await getLocationRanking(input.startDate, input.endDate);
      // Neo4j empty — fall back to live Toast API and trigger background ingest
      if (rows.length === 0) {
        console.log('[tools] Neo4j empty for ranking, fetching live from Toast API...');
        const { fetchOrders, RESTAURANTS } = await import('../toast/client.js');
        const locationData: any[] = [];
        await Promise.all(
          Object.entries(RESTAURANTS).map(async ([name, guid]) => {
            try {
              const orders = await fetchOrders(guid, String(input.endDate));
              let rev = 0, tips = 0, count = 0;
              for (const o of orders) {
                if (o.voided || o.deleted) continue;
                count++;
                for (const c of o.checks) {
                  // Net revenue = totalAmount - taxAmount - tipAmount (matches Toast admin "Net Sales")
                  const checkTips = (c.payments || []).reduce((s: number, p: any) => s + (p.tipAmount || 0), 0);
                  rev += (c.totalAmount || 0) - (c.taxAmount || 0) - checkTips;
                  for (const p of c.payments) tips += p.tipAmount || 0;
                }
              }
              if (count > 0) locationData.push({ location: name, totalOrders: count, totalRevenue: Math.round(rev * 100) / 100, totalTips: Math.round(tips * 100) / 100, avgCheck: Math.round(rev / count * 100) / 100 });
            } catch { /* skip */ }
          })
        );
        rows = locationData.sort((a, b) => b.totalRevenue - a.totalRevenue);
        // Kick off background ingest for next time
        ingestAllLocations(todayBusinessDate(), true).catch(() => {});
      }
      return { ranking: rows, dateRange: { from: input.startDate, to: input.endDate }, source: rows.length > 0 ? 'live' : 'empty' };
    });

    case 'get_top_items': return cached(
      `tool:get_top_items:${input.startDate}:${input.endDate}:${input.limit || 15}`,
      TTL.TOAST_3MIN,
      async () => {
      let items = await getTopItems(input.startDate, input.endDate, input.limit || 15);
      if (items.length === 0) {
        // Fall back to live Toast API
        const { fetchOrders, RESTAURANTS } = await import('../toast/client.js');
        const allItems: Record<string, number> = {};
        await Promise.all(
          Object.entries(RESTAURANTS).map(async ([, guid]) => {
            try {
              const orders = await fetchOrders(guid, String(input.endDate));
              for (const o of orders) {
                if (o.voided || o.deleted) continue;
                for (const c of o.checks)
                  for (const s of c.selections)
                    if (!s.voided) allItems[s.displayName] = (allItems[s.displayName] || 0) + (s.quantity || 1);
              }
            } catch { /* skip */ }
          })
        );
        items = Object.entries(allItems).sort((a, b) => b[1] - a[1]).slice(0, input.limit || 15).map(([item, totalQty]) => ({ item, totalQty }));
      }
      return { items, dateRange: { from: input.startDate, to: input.endDate } };
    });

    case 'get_revenue_trend': return cached(
      `tool:get_revenue_trend:${input.startDate}:${input.endDate}`,
      TTL.TOAST_3MIN,
      async () => {
      let trend = await getRevenueTrend(input.startDate, input.endDate);
      if (trend.length === 0) {
        // Single-day fallback from live API
        const { fetchOrders, RESTAURANTS } = await import('../toast/client.js');
        let rev = 0, orders = 0;
        await Promise.all(
          Object.entries(RESTAURANTS).map(async ([, guid]) => {
            try {
              const o = await fetchOrders(guid, String(input.endDate));
              for (const ord of o) {
                if (ord.voided || ord.deleted) continue;
                orders++;
                // Net revenue = totalAmount - taxAmount (matches Toast admin "Net Sales")
                for (const c of ord.checks) rev += (c.totalAmount || 0) - (c.taxAmount || 0);
              }
            } catch { /* skip */ }
          })
        );
        trend = [{ date: input.endDate, orders, revenue: Math.round(rev * 100) / 100 }];
      }
      return { trend, dateRange: { from: input.startDate, to: input.endDate } };
    });

    case 'search_r365': {
      const results = await searchR365(input.query, {
        topK:     input.topK,
        dateFrom: typeof input.dateFrom === 'string' ? input.dateFrom : undefined,
        dateTo:   typeof input.dateTo   === 'string' ? input.dateTo   : undefined,
        location: typeof input.location === 'string' ? input.location : undefined,
      });
      return { results, count: results.length };
    }

    case 'get_r365_window': return cached(
      `tool:get_r365_window:${input.startDate}:${input.endDate}`,
      TTL.R365_60MIN,
      async () => {
      const { startDate, endDate } = input;
      const filtered = await getR365RowsInRange(startDate, endDate);
      // Aggregate per location
      const byLoc: Record<string, { netSales: number; laborCost: number; laborHours: number; guestCount: number; paidoutTotal: number; overShort: number; days: number }> = {};
      for (const r of filtered) {
        if (!byLoc[r.location]) byLoc[r.location] = { netSales: 0, laborCost: 0, laborHours: 0, guestCount: 0, paidoutTotal: 0, overShort: 0, days: 0 };
        byLoc[r.location].netSales     += r.netSales;
        byLoc[r.location].laborCost    += r.laborCost;
        byLoc[r.location].laborHours   += r.laborHours;
        byLoc[r.location].guestCount   += r.guestCount;
        byLoc[r.location].paidoutTotal += (r as any).paidoutTotal ?? 0;
        byLoc[r.location].overShort    += r.overShort ?? 0;
        byLoc[r.location].days         += 1;
      }
      const summary = Object.entries(byLoc).map(([location, d]) => ({
        location,
        netSales:            d.netSales,
        laborCost:           d.laborCost,
        laborHours:          d.laborHours,
        laborPct:            d.netSales > 0 ? Math.round((d.laborCost / d.netSales) * 10000) / 100 : null,
        guestCount:          d.guestCount,
        paidoutTotal:        d.paidoutTotal,
        overShort:           d.overShort,
        expectedDeposit:     Math.round((d.netSales - d.paidoutTotal) * 100) / 100,
        days:                d.days,
      })).sort((a, b) => b.netSales - a.netSales);
      return { summary, dateRange: { from: startDate, to: endDate } };
    });

    case 'search_emails': {
      if (!userId) return { error: 'userId required for email search' };
      const results = await searchSimilarEmails(input.query, input.topK || 10, undefined, userId);
      return { results, count: results.length };
    }

    case 'get_reconciliation': return cached(
      `tool:get_reconciliation:${Math.min(Number(input.days) || 7, 365)}`,
      TTL.RECON_5MIN,
      async () => {
      const days = Math.min(Number(input.days) || 7, 365);
      const summary = await runReconciliation(days);
      // Return a compact view so the LLM doesn't get overwhelmed by 100+ raw records
      const discrepancies = summary.records.filter(r => r.status === 'discrepancy');
      const pending       = summary.records.filter(r => r.status === 'r365_pending');
      const missing       = summary.records.filter(r => r.status === 'missing_r365' || r.status === 'missing_toast');
      return {
        stats:           summary.byStatus,
        dateRange:       summary.dateRange,
        byLocation:      summary.byLocation,
        discrepancies:   discrepancies.slice(0, 20).map(r => ({
          location: r.location, date: r.date,
          toast: r.toastRevenue, r365: r.r365NetSales,
          delta: r.delta, deltaPct: r.deltaPct,
        })),
        pending:         pending.slice(0, 10).map(r => ({ location: r.location, date: r.date, r365NetSales: r.r365NetSales })),
        missing:         missing.slice(0, 10).map(r => ({ location: r.location, date: r.date, status: r.status })),
        fetchedAt:       summary.fetchedAt,
      };
    });

    case 'list_winin_deposits': {
      const statuses: WininDepositStatus[] | undefined = typeof input.status === 'string' && input.status
        ? input.status.split(',').map((s: string) => s.trim()).filter(Boolean) as WininDepositStatus[]
        : undefined;
      const limit = input.limit ? Math.min(500, Number(input.limit) || 50) : 50;
      const sinceDate = input.since ? new Date(input.since) : undefined;
      const untilDate = input.until ? new Date(input.until) : undefined;
      if (sinceDate && Number.isNaN(sinceDate.getTime())) {
        return { error: `Invalid 'since' date: ${input.since}` };
      }
      if (untilDate && Number.isNaN(untilDate.getTime())) {
        return { error: `Invalid 'until' date: ${input.until}` };
      }
      const rows = await listWininProposals({
        status:    statuses && statuses.length > 0 ? statuses : undefined,
        limit,
        phone:     typeof input.phone === 'string' ? input.phone : undefined,
        minAmount: typeof input.minAmount === 'number' ? input.minAmount : undefined,
        sinceDate, untilDate,
      });
      // Return a compact shape so the LLM doesn't drown in fields. Include the
      // information needed to talk about each row: identity, amounts, match, status.
      return {
        count: rows.length,
        deposits: rows.map(r => ({
          id:                 r._id,
          emailId:            r.emailId,
          receivedAt:         r.receivedAt,
          status:             r.status,
          match:              r.match.overall,
          matchNotes:         r.match.notes,
          emailName:          r.extracted.customerName,
          walletName:         r.wallet.customer,
          phone:              r.extracted.phone,
          amount:             r.extracted.amount,
          promoCode:          r.extracted.promoCode,
          isFirstDeposit:     r.extracted.isFirstDeposit,
          balanceBefore:      r.wallet.balance,
          balanceAfter:       r.execution?.balanceAfter ?? null,
          txId:               r.execution?.txId ?? null,
          rejectionReason:    r.rejectionReason,
        })),
      };
    }

    case 'get_winin_deposit': {
      if (!input.id || typeof input.id !== 'string') {
        return { error: 'id is required' };
      }
      const doc = await getWininProposal(input.id);
      if (!doc) return { error: `Deposit ${input.id} not found` };
      return doc;
    }

    case 'summarize_winin_deposits_today': {
      const day = typeof input.date === 'string' && input.date ? new Date(input.date) : new Date();
      if (Number.isNaN(day.getTime())) {
        return { error: `Invalid date: ${input.date}` };
      }
      const summary = await summarizeWininDay(day);
      return {
        date:               summary.date,
        total:              summary.total,
        totalAmount:        summary.totalAmount,
        byStatus:           summary.byStatus,
        matchRate:          summary.matchRate,
        mismatchRate:       summary.mismatchRate,
        phoneNotFoundRate:  summary.phoneNotFoundRate,
        largestPending:     summary.largestPending,
        highValuePending:   summary.highValuePending.map(r => ({
          id: r._id, name: r.extracted.customerName, phone: r.extracted.phone, amount: r.extracted.amount,
        })),
        recentMismatches:   summary.recentMismatches.map(r => ({
          id: r._id, name: r.extracted.customerName, phone: r.extracted.phone, amount: r.extracted.amount,
          notes: r.match.notes,
        })),
      };
    }

    case 'list_compliance_items': return cached(
      `tool:list_compliance_items:${JSON.stringify({s:input.severity,j:input.jurisdiction,src:input.sourceId,a:input.actionableOnly,d:input.sinceDays,l:input.limit})}`,
      TTL.COMPLIANCE_60MIN,
      async () => {
      const sevs: ComplianceSeverity[] | undefined = typeof input.severity === 'string' && input.severity
        ? input.severity.split(',').map((s: string) => s.trim()).filter(Boolean) as ComplianceSeverity[]
        : undefined;
      const sinceDays = typeof input.sinceDays === 'number' ? input.sinceDays : 7;
      const sinceDate = new Date(Date.now() - sinceDays * 86_400_000);
      const items = await listComplianceItems({
        jurisdiction:    typeof input.jurisdiction === 'string' ? input.jurisdiction : undefined,
        severity:        sevs && sevs.length > 0 ? sevs : undefined,
        sourceId:        typeof input.sourceId === 'string' ? input.sourceId : undefined,
        actionableOnly:  Boolean(input.actionableOnly),
        sinceDate,
        limit:           input.limit ? Math.min(100, Number(input.limit) || 25) : 25,
      });
      return {
        count: items.length,
        items: items.map(i => ({
          id:                 i._id,
          source:             i.sourceName,
          jurisdiction:       i.jurisdiction,
          title:              i.title,
          url:                i.url,
          publishedAt:        i.publishedAt,
          firstSeenAt:        i.firstSeenAt,
          severity:           i.severity,
          summary:            i.summary,
          topics:             i.topics,
          deadlines:          i.deadlines,
          actionableForWinin: i.actionableForWinin,
        })),
      };
    });

    case 'list_compliance_deadlines': return cached(
      `tool:list_compliance_deadlines:${typeof input.withinDays === 'number' ? input.withinDays : 90}:${input.includeOverdue !== false}`,
      TTL.COMPLIANCE_60MIN,
      async () => {
      const withinDays = typeof input.withinDays === 'number' ? input.withinDays : 90;
      const includeOverdue = input.includeOverdue !== false;
      const deadlines = await listComplianceDeadlines({ withinDays, includeOverdue });
      return {
        count:     deadlines.length,
        deadlines: deadlines.map(d => ({
          dueDate:    d.dueDate,
          daysOut:    Math.floor((d.dueDate.getTime() - Date.now()) / 86_400_000),
          type:       d.type,
          label:      d.label,
          severity:   d.severity,
          source:     d.sourceName,
          itemTitle:  d.itemTitle,
          itemUrl:    d.itemUrl,
        })),
      };
    });

    case 'get_compliance_digest': return cached(
      `tool:get_compliance_digest`,
      TTL.COMPLIANCE_60MIN,
      async () => {
      const digest = await getLatestComplianceDigest();
      if (!digest) return { error: 'No digest available yet — the poller has not produced one. It runs hourly after server boot.' };
      return digest;
    });

    case 'list_compliance_sources': return cached(
      `tool:list_compliance_sources`,
      TTL.COMPLIANCE_60MIN,
      async () => {
      const lastFetches = await complianceLastFetches();
      return {
        sources: COMPLIANCE_SOURCES.map(s => {
          const last = lastFetches[s.id];
          return {
            id:           s.id,
            name:         s.name,
            url:          s.url,
            jurisdiction: s.jurisdiction,
            fetchType:    s.fetchType,
            lastFetched:  last ? last.startedAt : null,
            lastOk:       last ? last.ok : null,
            lastError:    last ? last.error : null,
            itemsLastRun: last ? last.itemsExtracted : 0,
          };
        }),
      };
    });

    // ─── Per-bakery (BAKERY_TOOLS) ───────────────────────────────────────────

    case 'list_clocked_in': {
      const target = typeof input.location === 'string' ? canonicalBakery(input.location) : null;
      const bakeries = target
        ? [{ name: target, guid: RESTAURANTS[target], collection: '' }]
        : eachBakeryLocation();
      const out: any[] = [];
      const now = Date.now();
      for (const b of bakeries) {
        if (!b.name) continue;
        const live = await liveShifts(b.name);
        for (const s of live) {
          const [emp, job] = await Promise.all([
            employeeByGuid(b.name, s.employeeGuid),
            jobByGuid(b.name, s.jobGuid),
          ]);
          const elapsedH = Math.max(0, (now - s.inDate.getTime()) / 3_600_000);
          out.push({
            location:       b.name,
            employee:       emp?.fullName ?? '(unknown)',
            role:           job?.title ?? '(unknown)',
            inAt:           s.inDate,
            hoursSoFar:     Math.round(elapsedH * 100) / 100,
            hourlyWage:     s.hourlyWage,
            laborCostSoFar: Math.round(elapsedH * s.hourlyWage * 100) / 100,
          });
        }
      }
      out.sort((a, b) => a.inAt.getTime() - b.inAt.getTime());
      return { count: out.length, shifts: out };
    }

    case 'get_labor_by_role': {
      const location = canonicalBakery(input.location);
      if (!location) return { error: `Unknown bakery: ${input.location}` };
      const startStr = String(input.startDate);
      const endStr   = String(input.endDate);
      const lcol = await laborCol(location);
      const jcol = await jobsCol(location);
      const [shifts, jobs] = await Promise.all([
        lcol.find({ businessDate: { $gte: startStr, $lte: endStr }, deleted: { $ne: true } }).toArray(),
        jcol.find({}).toArray(),
      ]);
      const jobByGuidMap = new Map(jobs.map(j => [j._id, j]));
      const agg = new Map<string, { title: string; laborCost: number; regularHours: number; overtimeHours: number; shiftCount: number }>();
      for (const s of shifts) {
        const job = jobByGuidMap.get(s.jobGuid);
        const title = job?.title ?? '(unknown role)';
        const r = agg.get(title) ?? { title, laborCost: 0, regularHours: 0, overtimeHours: 0, shiftCount: 0 };
        r.laborCost     += s.laborCost;
        r.regularHours  += s.regularHours;
        r.overtimeHours += s.overtimeHours;
        r.shiftCount    += 1;
        agg.set(title, r);
      }
      const rows = [...agg.values()]
        .map(r => ({
          ...r,
          laborCost:     Math.round(r.laborCost     * 100) / 100,
          regularHours:  Math.round(r.regularHours  * 100) / 100,
          overtimeHours: Math.round(r.overtimeHours * 100) / 100,
        }))
        .sort((a, b) => b.laborCost - a.laborCost);
      const total = rows.reduce((s, r) => s + r.laborCost, 0);
      return { location, dateRange: { from: startStr, to: endStr }, totalLaborCost: Math.round(total * 100) / 100, byRole: rows };
    }

    case 'get_employee_shifts': {
      const location = canonicalBakery(input.location);
      if (!location) return { error: `Unknown bakery: ${input.location}` };
      const query = String(input.employeeName ?? '').trim().toLowerCase();
      if (!query) return { error: 'employeeName is required' };
      const limit = Math.min(200, Number(input.limit) || 20);

      const ecol = await employeesCol(location);
      const matches = await ecol.find({}).toArray();
      const filtered = matches.filter(e => e.fullName.toLowerCase().includes(query));
      if (filtered.length === 0) return { location, query, matches: [], shifts: [] };

      const guids = filtered.map(e => e._id);
      const lcol = await laborCol(location);
      const shifts = await lcol.find({ employeeGuid: { $in: guids }, deleted: { $ne: true } }).sort({ inDate: -1 }).limit(limit).toArray();
      const jcol = await jobsCol(location);
      const jobs = await jcol.find({}).toArray();
      const jobByGuidMap = new Map(jobs.map(j => [j._id, j]));
      const empByGuid = new Map(filtered.map(e => [e._id, e]));
      return {
        location,
        query,
        matches: filtered.map(e => ({ guid: e._id, fullName: e.fullName, email: e.email })),
        shifts: shifts.map(s => ({
          businessDate: s.businessDate,
          employee:     empByGuid.get(s.employeeGuid)?.fullName ?? '(unknown)',
          role:         jobByGuidMap.get(s.jobGuid)?.title ?? '(unknown)',
          inDate:       s.inDate, outDate: s.outDate,
          regularHours: s.regularHours, overtimeHours: s.overtimeHours,
          hourlyWage:   s.hourlyWage, laborCost: s.laborCost,
          deleted:      s.deleted,
        })),
      };
    }

    case 'list_employees': {
      const target = typeof input.location === 'string' ? canonicalBakery(input.location) : null;
      const query  = typeof input.query === 'string' ? input.query.trim().toLowerCase() : '';
      const limit  = Math.min(500, Number(input.limit) || 50);
      const bakeries = target ? [target] : eachBakeryLocation().map(b => b.name);
      const out: any[] = [];
      for (const loc of bakeries) {
        const col = await employeesCol(loc);
        const filter = query ? { fullName: { $regex: query, $options: 'i' } as any } : {};
        const rows = await col.find(filter).limit(limit).toArray();
        for (const e of rows) {
          out.push({
            location: loc,
            fullName: e.fullName,
            email:    e.email,
            jobs:     e.jobs.map(j => j.title),
          });
          if (out.length >= limit) break;
        }
        if (out.length >= limit) break;
      }
      return { count: out.length, employees: out };
    }

    case 'get_cash_anomalies': {
      const location = canonicalBakery(input.location);
      if (!location) return { error: `Unknown bakery: ${input.location}` };
      const startStr = String(input.startDate);
      const endStr   = String(input.endDate);
      const types: string[] | null = typeof input.types === 'string' && input.types
        ? input.types.split(',').map((s: string) => s.trim()).filter(Boolean)
        : null;
      const minAmount = typeof input.minAmount === 'number' ? input.minAmount : 0;

      const col = await cashCol(location);
      const filter: any = { businessDate: { $gte: startStr, $lte: endStr } };
      if (types) filter.type = { $in: types };
      else       filter.type = { $ne: 'CASH_COLLECTED' };
      const rows = await col.find(filter).sort({ date: -1 }).toArray();
      const filtered = rows.filter(r => Math.abs(r.amount) >= minAmount);
      const summary: Record<string, { count: number; total: number }> = {};
      for (const r of filtered) {
        if (!summary[r.type]) summary[r.type] = { count: 0, total: 0 };
        summary[r.type].count += 1;
        summary[r.type].total += r.amount;
      }
      for (const k of Object.keys(summary)) summary[k].total = Math.round(summary[k].total * 100) / 100;
      return {
        location, dateRange: { from: startStr, to: endStr },
        summary,
        entries: filtered.slice(0, 50).map(e => ({
          businessDate: e.businessDate, date: e.date, type: e.type,
          amount: e.amount, reason: e.reasonName, noSale: e.noSale,
        })),
        truncated: filtered.length > 50,
      };
    }

    case 'get_bakery_info': {
      const location = canonicalBakery(input.location);
      if (!location) return { error: `Unknown bakery: ${input.location}` };
      const info = await getInfo(location);
      if (!info) return { error: `No info doc for ${location} yet — bakery poller may not have run.` };
      return info;
    }

    case 'get_r365_for_bakery': {
      const location = canonicalBakery(input.location);
      if (!location) return { error: `Unknown bakery: ${input.location}` };
      const limit = Math.min(1000, Number(input.limit) || 90);
      const rows = await getR365ForLocation(location, String(input.startDate), String(input.endDate));
      return {
        location,
        dateRange: { from: input.startDate, to: input.endDate },
        count: Math.min(rows.length, limit),
        truncated: rows.length > limit,
        rows: rows.slice(0, limit).map(r => ({
          date: r.date, status: r.status, netSales: r.netSales,
          totalDeposit: r.totalDeposit, overShort: r.overShort, guestCount: r.guestCount,
        })),
      };
    }

    case 'compute_splh': {
      const location = canonicalBakery(input.location);
      if (!location) return { error: `Unknown bakery: ${input.location}` };
      const start = Number(input.startDate);
      const end   = Number(input.endDate);
      // Toast revenue from Neo4j ranking (single-location filter)
      const ranking = await getLocationRanking(start, end).catch(() => []);
      const row = (ranking as any[]).find((r: any) => r.location === location);
      const revenue = row && row.totalRevenue != null ? Number(row.totalRevenue) : 0;
      // Labor hours from per-bakery labor collection
      const dailyTotals = await sumLaborByDay(location, String(start), String(end));
      const laborHours = dailyTotals.reduce((s, d) => s + d.regularHours + d.overtimeHours, 0);
      const laborCost  = dailyTotals.reduce((s, d) => s + d.laborCost, 0);
      const splh = laborHours > 0 ? Math.round((revenue / laborHours) * 100) / 100 : null;
      return {
        location, dateRange: { from: start, to: end },
        revenue: Math.round(revenue * 100) / 100,
        laborHours: Math.round(laborHours * 100) / 100,
        laborCost: Math.round(laborCost * 100) / 100,
        splh,
        guidance: splh == null
          ? 'No labor hours in window; SPLH not computable.'
          : splh < 80  ? 'Below typical cafe target ($80–150/hr) — may indicate overstaffing.'
          : splh > 150 ? 'Above typical cafe target — may indicate understaffing or strong sales.'
          : 'Within typical cafe target ($80–150/hr).',
      };
    }

    default:
      return { error: `Unknown tool: ${name}` };
  }
}

/** Find the canonical RESTAURANTS key (e.g. "Bird Road") from a fuzzy
 *  user input — matches case-insensitively, tolerates trailing whitespace,
 *  underscores, hyphens. Returns null if no unique match. */
function canonicalBakery(input: string): string | null {
  if (!input || typeof input !== 'string') return null;
  const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const target = normalize(input);
  if (!target) return null;
  for (const k of Object.keys(RESTAURANTS)) {
    if (normalize(k) === target) return k;
  }
  // Substring fallback — allow "kendall" to match "Kendall", "n miami" → "N Miami Beach"
  const matches = Object.keys(RESTAURANTS).filter(k => normalize(k).includes(target));
  return matches.length === 1 ? matches[0] : null;
}
