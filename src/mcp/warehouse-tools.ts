// The whole CAO warehouse as two MCP tools.
//
// WHY TWO TOOLS AND NOT TWENTY-THREE
//   One tool per table would need a hand-written schema each, and would still
//   only answer the questions someone anticipated. A model exploring data does
//   not know in advance which aggregate it wants — it wants to look at the
//   schema, write a query, read the result, and write a better one. So the
//   surface is: show me what is here, and run this SQL.
//
//   The 18 Neo4j-backed tools remain alongside these. They cover the bakery
//   figures, which are not in the lakehouse yet. These cover everything that is.
//
// THE SIDECAR IS THE ONLY WAY IN
//   Node cannot read Lance. workers/lakehouse-query owns the DuckDB connection,
//   the read-only enforcement and the tenant filtering; this module is a client
//   and deliberately holds no policy of its own. Anything that looks like a
//   security decision here would be a second place to get it wrong.

import type { Tool } from '@anthropic-ai/sdk/resources/messages';

const SIDECAR = process.env.LAKEHOUSE_QUERY_URL || 'http://host.docker.internal:8141';
const TOKEN = process.env.LAKEHOUSE_QUERY_TOKEN || '';
const TIMEOUT_MS = Number(process.env.LAKEHOUSE_QUERY_TIMEOUT_MS || 60_000);

/** Tool names this module owns. Routed here instead of to executeTool. */
export const WAREHOUSE_TOOL_NAMES = ['list_cao_tables', 'query_cao_warehouse'] as const;

export const WAREHOUSE_TOOLS: Tool[] = [
  {
    name: 'list_cao_tables',
    description:
      'List every table in the CAO lakehouse with its row count and full column schema. ' +
      'CALL THIS FIRST before writing any SQL — it is how you learn what exists and what the columns are actually called. ' +
      'Covers sportsbook email traffic, the IWCS financial ledger, the winin deposit RPA process ledger and call records, ' +
      'plus the bakery orders/items/locations/daily-finance tables. Some tables are provisioned but not yet loaded and will show 0 rows.',
    input_schema: { type: 'object' as const, properties: {}, required: [] },
  },
  {
    name: 'query_cao_warehouse',
    description:
      'Run a read-only SQL SELECT against the CAO lakehouse and get the rows back. ' +
      'DuckDB syntax. One statement only; SELECT or WITH...SELECT. Results are capped, and the response says when it truncated. ' +
      'Use list_cao_tables first to get exact table and column names — guessing them wastes a round trip. ' +
      'This is the right tool for any question the fixed-shape tools do not already answer: joins across tables, ' +
      'custom groupings, time buckets, distributions, or anything about the sportsbook and winin data.',
    input_schema: {
      type: 'object' as const,
      properties: {
        sql: {
          type: 'string',
          description: 'A single SELECT (or WITH ... SELECT) statement. Example: select node, count(*) n from winin_process_ledger group by node order by n desc',
        },
      },
      required: ['sql'],
    },
  },
];

function headers(tenant: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'X-Tenant-Id': tenant,
    ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
  };
}

async function call(path: string, init: RequestInit, tenant: string): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${SIDECAR}${path}`, { ...init, headers: headers(tenant), signal: controller.signal });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      // The sidecar's refusal text is written for a model to correct itself
      // against ("only a single statement is allowed"), so it is passed through
      // rather than flattened into a generic failure.
      throw new Error(String((body as any)?.error || `warehouse returned ${res.status}`));
    }
    return body;
  } catch (err: any) {
    if (err?.name === 'AbortError') throw new Error(`warehouse query timed out after ${TIMEOUT_MS}ms`);
    if (/ECONNREFUSED|fetch failed|ENOTFOUND/i.test(err?.message ?? '')) {
      throw new Error('the lakehouse query service is not running on the host');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function isWarehouseTool(name: string): boolean {
  return (WAREHOUSE_TOOL_NAMES as readonly string[]).includes(name);
}

/** Execute one of the warehouse tools. Mirrors executeTool's shape. */
export async function executeWarehouseTool(
  name: string, input: Record<string, any>, tenantId: string,
): Promise<any> {
  if (name === 'list_cao_tables') {
    const r = await call('/tables', { method: 'GET' }, tenantId);
    return {
      tables: r.tables,
      // Surfaced so a model can tell "this table is empty" from "this table has
      // no tenant column and is therefore unfiltered" — different facts.
      unfilteredNoTenantColumn: r.unfilteredNoTenantColumn,
      note: 'Tables showing 0 rows are provisioned but not yet loaded. The bakery order and finance tables are currently in that state.',
    };
  }
  if (name === 'query_cao_warehouse') {
    const sql = String(input?.sql ?? '');
    if (!sql.trim()) throw new Error('sql is required');
    return call('/query', { method: 'POST', body: JSON.stringify({ sql }) }, tenantId);
  }
  throw new Error(`not a warehouse tool: ${name}`);
}

/** Health of the sidecar, for startup logging. Never throws. */
export async function warehouseHealth(): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await fetch(`${SIDECAR}/healthz`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return { ok: false, detail: `returned ${res.status}` };
    const b = await res.json() as any;
    return { ok: true, detail: `db=${b.db} maxRows=${b.maxRows}` };
  } catch (err: any) {
    return { ok: false, detail: err?.message ?? 'unreachable' };
  }
}
