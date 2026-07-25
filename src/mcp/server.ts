// CAO as an MCP server — Claude calls the warehouse directly.
//
// WHAT THIS GIVES YOU
//   The agent graph answers a question in one shot: plan, gather, answer. That
//   is right for WhatsApp, where the operator wants a number and a chart. It is
//   wrong for exploration, where the next question depends on the last answer
//   and you want to follow a thread for twenty minutes.
//
//   MCP inverts the control loop. Instead of CAO driving a model, Claude drives
//   CAO's tools and decides what to ask next. The tools, their grounding and the
//   deterministic layer behind them are unchanged — this is a second front door
//   onto executeTool, not a second implementation of anything.
//
// STDIO FIRST, DELIBERATELY
//   This transport runs the server as a subprocess of the client, so it is
//   reachable only by whoever can already run processes on this box. Nothing is
//   exposed to the internet and no OAuth is required to prove it works. The
//   remote transport for claude.ai is a transport swap on this same surface,
//   worth doing once the tool surface has proven itself in real use.
//
// WHAT IT DOES NOT DO
//   It exposes no tool that is not in an explicit allowlist group, and defaults
//   to business aggregates only — no employee records, no sportsbook customers,
//   no mailbox. See allowlist.ts for why that is a group allowlist rather than a
//   read-only filter.

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema, ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { Tool } from '@anthropic-ai/sdk/resources/messages';
import { AGENT_TOOLS, executeTool } from '../agents/tools.js';
import { allowedTools, enabledGroups, mayCall, groupOf } from './allowlist.js';
import { WAREHOUSE_TOOLS, isWarehouseTool, executeWarehouseTool } from './warehouse-tools.js';

/**
 * The CAO user these calls run as.
 *
 * executeTool scopes the per-user tools (mailbox, conversation memory) on this.
 * stdio has no session to derive it from, so it is configured — and when it is
 * absent, the tools that need it fail on their own rather than being handed a
 * silent default that reads someone else's data.
 */
const MCP_USER_ID = process.env.MCP_USER_ID || '';
const MCP_USER_NAME = process.env.MCP_USER_NAME || 'MCP client';
/** Which tenant's rows the warehouse tools may read. */
const MCP_TENANT_ID = process.env.MCP_TENANT_ID || 'cao';

/**
 * Everything callable over MCP: the agent tools, plus the warehouse pair.
 *
 * The warehouse tools are MCP-only on purpose. They give a model arbitrary SQL,
 * which is right for exploration and wrong for the WhatsApp channel, where the
 * answer has to be one grounded number and a chart.
 */
export function allToolDefinitions(): Tool[] {
  const seen = new Map<string, Tool>();
  for (const tools of Object.values(AGENT_TOOLS)) {
    for (const t of tools) if (!seen.has(t.name)) seen.set(t.name, t);
  }
  for (const t of WAREHOUSE_TOOLS) seen.set(t.name, t);
  return [...seen.values()];
}

/**
 * Dispatch one MCP tool call. Shared by the stdio and remote servers so the
 * routing and the allowlist decision cannot drift between them.
 */
export async function callMcpTool(
  name: string, args: Record<string, any>, userId: string | undefined, userName: string, tenantId: string,
): Promise<unknown> {
  return isWarehouseTool(name)
    ? executeWarehouseTool(name, args, tenantId)
    : executeTool(name, args, userId, userName);
}

/** The subset this server exposes, in a stable order so listings do not churn. */
export function exposedTools(env: Record<string, string | undefined> = process.env): Tool[] {
  const allow = allowedTools(env);
  return allToolDefinitions()
    .filter(t => allow.has(t.name))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Anthropic tool -> MCP tool. The schema is the same JSON Schema object in both,
 * which is the reason this bridge is small: the descriptions were already
 * written for a model deciding whether to call something.
 */
export function toMcpTool(t: Tool): { name: string; description: string; inputSchema: unknown } {
  return {
    name: t.name,
    description: t.description ?? '',
    inputSchema: t.input_schema,
  };
}

/**
 * MCP wants tool results as content blocks. Rows go back as JSON text rather
 * than prose: the client is a model that will do its own reading, and
 * summarising here would throw away exactly the detail it is asking for.
 */
export function toolResultContent(result: unknown): { type: 'text'; text: string }[] {
  const text = typeof result === 'string' ? result : JSON.stringify(result, neo4jInts, 2);
  return [{ type: 'text', text }];
}

/**
 * Neo4j returns 64-bit integers as {low, high}. Passed through raw, a count of
 * 3,417 reaches the client as {"low":3417,"high":0} and gets read as a range —
 * which is exactly what happened on the WhatsApp path before it was fixed there.
 */
function neo4jInts(_key: string, value: unknown): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const v = value as Record<string, unknown>;
    const keys = Object.keys(v);
    if (keys.length === 2 && typeof v.low === 'number' && typeof v.high === 'number') {
      return v.high === 0 || v.high === -1 ? v.low : v.low + v.high * 4294967296;
    }
  }
  return value;
}

export function buildServer(): Server {
  const server = new Server(
    { name: 'cao', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: exposedTools().map(toMcpTool),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, any>;

    // The allowlist is enforced HERE, on the call, not only on the listing. A
    // client that never listed, or that remembers a tool from an older session
    // with a wider configuration, still cannot reach it.
    const decision = mayCall(name);
    if (!decision.allowed) {
      console.error(`[mcp] DENIED ${name}: ${decision.reason}`);
      return {
        isError: true,
        content: [{ type: 'text' as const, text: `Not available: ${decision.reason}` }],
      };
    }

    const t0 = Date.now();
    try {
      const result = await callMcpTool(name, args, MCP_USER_ID || undefined, MCP_USER_NAME, MCP_TENANT_ID);
      // stderr, never stdout: stdout carries the protocol and anything else
      // written there corrupts the stream.
      console.error(`[mcp] ${name}(${JSON.stringify(args).slice(0, 120)}) ok in ${Date.now() - t0}ms`);
      return { content: toolResultContent(result) };
    } catch (err: any) {
      console.error(`[mcp] ${name} failed in ${Date.now() - t0}ms: ${err.message}`);
      return {
        isError: true,
        content: [{ type: 'text' as const, text: `${name} failed: ${err.message}` }],
      };
    }
  });

  return server;
}

async function main(): Promise<void> {
  const groups = enabledGroups();
  const tools = exposedTools();
  console.error(`[mcp] cao server starting — groups: ${groups.join(', ')}`);
  console.error(`[mcp] exposing ${tools.length} of ${allToolDefinitions().length} tools`);
  for (const t of tools) console.error(`[mcp]   ${t.name} (${groupOf(t.name)})`);
  if (!MCP_USER_ID) {
    console.error('[mcp] MCP_USER_ID is unset — per-user tools (mailbox, memory) will not resolve');
  }

  await buildServer().connect(new StdioServerTransport());
  console.error('[mcp] connected on stdio');
}

// Only run when executed directly, so tests can import the builders.
if (process.argv[1] && process.argv[1].endsWith('mcp/server.js')) {
  main().catch(err => {
    console.error(`[mcp] fatal: ${err.stack || err.message}`);
    process.exit(1);
  });
}
