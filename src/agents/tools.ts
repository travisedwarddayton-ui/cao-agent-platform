// Anthropic tool definitions + executors for all agents
// Every tool here is a real function call — no string stubs.

import type { Tool } from '@anthropic-ai/sdk/resources/messages.js';
import { getLocationRanking, getTopItems, getRevenueTrend } from '../toast/schema.js';
import { searchOrders } from '../toast/embeddings.js';
import { searchR365 } from '../r365/embeddings.js';
import { searchSimilarEmails } from '../graph/embeddings.js';
import { getLatestSales, buildR365ContextString, toastDateToIso } from '../r365/scraper.js';
import { getRecentR365Rows } from '../r365/store.js';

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
    description: 'Get R365 aggregated totals (net sales, labor cost, labor %, guest count) per location for a specific date window. More precise than the injected context for custom date ranges.',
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
  finance:    [...TOAST_TOOLS, ...R365_TOOLS, ...EMAIL_TOOLS],
  operations: [...TOAST_TOOLS, ...EMAIL_TOOLS],
  reports:    [...EMAIL_TOOLS, ...R365_TOOLS],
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
      const rows = await getLocationRanking(input.startDate, input.endDate);
      return { ranking: rows, dateRange: { from: input.startDate, to: input.endDate } };
    }

    case 'get_top_items': {
      const items = await getTopItems(input.startDate, input.endDate, input.limit || 15);
      return { items, dateRange: { from: input.startDate, to: input.endDate } };
    }

    case 'get_revenue_trend': {
      const trend = await getRevenueTrend(input.startDate, input.endDate);
      return { trend, dateRange: { from: input.startDate, to: input.endDate } };
    }

    case 'search_r365': {
      const results = await searchR365(input.query, input.topK || 10);
      return { results, count: results.length };
    }

    case 'get_r365_window': {
      const rows = await getRecentR365Rows(30); // fetch enough history, then filter
      const { startDate, endDate } = input;
      const filtered = rows.filter(r => r.date >= startDate && r.date <= endDate);
      // Aggregate per location
      const byLoc: Record<string, { netSales: number; laborCost: number; laborHours: number; guestCount: number; days: number }> = {};
      for (const r of filtered) {
        if (!byLoc[r.location]) byLoc[r.location] = { netSales: 0, laborCost: 0, laborHours: 0, guestCount: 0, days: 0 };
        byLoc[r.location].netSales   += r.netSales;
        byLoc[r.location].laborCost  += r.laborCost;
        byLoc[r.location].laborHours += r.laborHours;
        byLoc[r.location].guestCount += r.guestCount;
        byLoc[r.location].days       += 1;
      }
      const summary = Object.entries(byLoc).map(([location, d]) => ({
        location,
        netSales:   d.netSales,
        laborCost:  d.laborCost,
        laborHours: d.laborHours,
        laborPct:   d.netSales > 0 ? Math.round((d.laborCost / d.netSales) * 10000) / 100 : null,
        guestCount: d.guestCount,
        days:       d.days,
      })).sort((a, b) => b.netSales - a.netSales);
      return { summary, dateRange: { from: startDate, to: endDate } };
    }

    case 'search_emails': {
      if (!userId) return { error: 'userId required for email search' };
      const results = await searchSimilarEmails(input.query, input.topK || 10);
      return { results, count: results.length };
    }

    default:
      return { error: `Unknown tool: ${name}` };
  }
}
