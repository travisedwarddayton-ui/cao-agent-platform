// Anthropic tool definitions + executors for all agents
// Every tool here is a real function call — no string stubs.

import type { Tool } from '@anthropic-ai/sdk/resources/messages.js';
import { getLocationRanking, getTopItems, getRevenueTrend } from '../toast/schema.js';
import { searchOrders } from '../toast/embeddings.js';
import { searchR365 } from '../r365/embeddings.js';
import { searchSimilarEmails } from '../graph/embeddings.js';
import { getLatestSales, buildR365ContextString, toastDateToIso } from '../r365/scraper.js';
import { getRecentR365Rows, getR365RowsInRange } from '../r365/store.js';
import { ingestAllLocations, todayBusinessDate } from '../toast/ingest.js';
import { runReconciliation } from '../reconciliation/engine.js';

// ─── Tool schemas ─────────────────────────────────────────────────────────────

export const TOAST_TOOLS: Tool[] = [
  {
    name: 'search_toast_orders',
    description: 'Semantic search across Toast POS orders using natural language. Use for pattern queries like "busy Saturday mornings in Islamorada", "high-tip dine-in orders", "slow Mondays at Kendall", "large group orders", "online orders with discounts".',
    input_schema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Natural language search query describing the orders you want to find' },
        topK:  { type: 'number', description: 'Number of results to return (default 20, max 50)' },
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
    description: 'Semantic search across R365 daily sales summaries using natural language. Use for queries like "locations with high labor costs", "worst labor percentage days", "best guest count weekends", "Islamorada revenue dips", "approved vs in-progress days".',
    input_schema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Natural language search query' },
        topK:  { type: 'number', description: 'Number of results to return (default 10)' },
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
export const AGENT_TOOLS: Record<string, Tool[]> = {
  finance:    [...TOAST_TOOLS, ...R365_TOOLS, ...RECON_TOOLS, ...EMAIL_TOOLS],
  operations: [...TOAST_TOOLS, ...R365_TOOLS, ...RECON_TOOLS, ...EMAIL_TOOLS],
  reports:    [...TOAST_TOOLS, ...R365_TOOLS, ...EMAIL_TOOLS],
  email:      [...EMAIL_TOOLS],
  assistant:  [...TOAST_TOOLS, ...R365_TOOLS, ...EMAIL_TOOLS],
  sportsbook: [],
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

    case 'search_toast_orders': {
      const results = await searchOrders(input.query, input.topK || 20);
      return { results, count: results.length };
    }

    case 'get_location_ranking': {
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
                  rev += c.totalAmount || 0;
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
    }

    case 'get_top_items': {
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
    }

    case 'get_revenue_trend': {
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
                for (const c of ord.checks) rev += c.totalAmount || 0;
              }
            } catch { /* skip */ }
          })
        );
        trend = [{ date: input.endDate, orders, revenue: Math.round(rev * 100) / 100 }];
      }
      return { trend, dateRange: { from: input.startDate, to: input.endDate } };
    }

    case 'search_r365': {
      const results = await searchR365(input.query, input.topK || 10);
      return { results, count: results.length };
    }

    case 'get_r365_window': {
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
    }

    case 'search_emails': {
      if (!userId) return { error: 'userId required for email search' };
      const results = await searchSimilarEmails(input.query, input.topK || 10, undefined, userId);
      return { results, count: results.length };
    }

    case 'get_reconciliation': {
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
    }

    default:
      return { error: `Unknown tool: ${name}` };
  }
}
