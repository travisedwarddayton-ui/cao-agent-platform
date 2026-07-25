// Which CAO tools an MCP client may call.
//
// THE DEFAULT IS DENY, AND THAT IS THE WHOLE DESIGN
//   Every other caller of executeTool is inside this box: the web UI behind a
//   session, the WhatsApp channel behind a paired device. An MCP client is not.
//   It is Claude, driven by whoever is typing, and in the remote case it arrives
//   from Anthropic's servers over the public internet.
//
//   So this is an ALLOWLIST keyed by group, never a denylist. A tool added to
//   tools.ts next month is unreachable from MCP until someone puts it in a group
//   here on purpose. The failure mode of a denylist — a new tool silently
//   exposed because nobody remembered to block it — cannot happen.
//
// READ-ONLY IS NOT ENOUGH; LEAST PRIVILEGE IS THE POINT
//   All 39 tools happen to be read-shaped today, so "read-only" would admit
//   everything and protect nothing. The real distinction is what the rows
//   CONTAIN. Business aggregates are numbers about a company. Employee shifts,
//   sportsbook deposits and the operator's mailbox are personal data about
//   named people, and none of it is needed to answer "how did Coral Way do last
//   week". Those groups are opt-in, individually, by environment variable.

/** Tool groups, ordered from least to most sensitive. */
export type ToolGroup = 'business' | 'warehouse' | 'compliance' | 'uber' | 'staff' | 'sportsbook' | 'email' | 'memory';

export const TOOL_GROUPS: Record<ToolGroup, readonly string[]> = {
  /**
   * The analysis surface: Toast orders, R365 finance, reconciliation, data
   * quality. Aggregates about the business, no personal data. This is what
   * "interactive data analysis" actually needs, and it is the only group on by
   * default.
   */
  business: [
    'search_toast_orders', 'get_location_ranking', 'get_top_items', 'get_revenue_trend',
    'get_item_sales', 'get_item_copurchase', 'search_r365', 'get_r365_window',
    'get_reconciliation', 'check_data_coherence', 'get_cash_anomalies',
    'get_bakery_info', 'get_r365_for_bakery', 'compute_splh',
    'get_data_quality_report', 'get_proven_cash_overshort', 'get_cash_rule',
    'get_data_freshness',
  ],
  /**
   * The CAO lakehouse itself: schema listing plus read-only SQL over every
   * table. On by default because it IS the warehouse — the fixed-shape tools
   * above only cover the questions someone anticipated, and this covers the
   * rest. The sidecar enforces read-only and tenant filtering; nothing here can
   * write, and there is no table it can reach that the sidecar does not expose.
   */
  warehouse: ['list_cao_tables', 'query_cao_warehouse'],
  /** Regulatory calendar and sources. Public-facing information, low risk. */
  compliance: [
    'list_compliance_items', 'list_compliance_deadlines',
    'get_compliance_digest', 'list_compliance_sources',
  ],
  /** Uber Eats reconciliation ledger. Business figures, third-party payouts. */
  uber: [
    'get_uber_ledger', 'search_uber_reconciliations',
    'get_uber_location_mapping', 'get_uber_diff_distribution',
  ],
  /** NAMED EMPLOYEES: shifts, wages, who is on the clock. Personal data. */
  staff: ['list_clocked_in', 'get_labor_by_role', 'get_employee_shifts', 'list_employees'],
  /** NAMED CUSTOMERS and their deposits. PII, and a different client's book. */
  sportsbook: ['list_winin_deposits', 'get_winin_deposit', 'summarize_winin_deposits_today', 'get_sportsbook_overview'],
  /** The operator's own mailbox. Never business data — private correspondence. */
  email: ['search_emails', 'get_inbox', 'get_account_emails', 'list_email_accounts'],
  /** Past chat transcripts, which quote whatever was discussed in them. */
  memory: ['search_past_conversations'],
};

/** On unless explicitly disabled; everything else is off unless enabled. */
const DEFAULT_ON: ToolGroup[] = ['business', 'warehouse'];

export const GROUP_ENV: Record<ToolGroup, string> = {
  business:   'MCP_ENABLE_BUSINESS',
  warehouse:  'MCP_ENABLE_WAREHOUSE',
  compliance: 'MCP_ENABLE_COMPLIANCE',
  uber:       'MCP_ENABLE_UBER',
  staff:      'MCP_ENABLE_STAFF',
  sportsbook: 'MCP_ENABLE_SPORTSBOOK',
  email:      'MCP_ENABLE_EMAIL',
  memory:     'MCP_ENABLE_MEMORY',
};

/**
 * Groups this process may serve, resolved from the environment.
 *
 * Pure over an injected env so the resolution is testable and so a mistake is
 * visible in a test rather than discovered by an MCP client reading payroll.
 */
export function enabledGroups(env: Record<string, string | undefined> = process.env): ToolGroup[] {
  return (Object.keys(TOOL_GROUPS) as ToolGroup[]).filter(g => {
    const raw = env[GROUP_ENV[g]];
    if (raw === undefined) return DEFAULT_ON.includes(g);
    return raw === 'true';
  });
}

/** The concrete tool names this process may call. */
export function allowedTools(env: Record<string, string | undefined> = process.env): Set<string> {
  const out = new Set<string>();
  for (const g of enabledGroups(env)) for (const t of TOOL_GROUPS[g]) out.add(t);
  return out;
}

/** Which group a tool belongs to, or null when it is in none (so: denied). */
export function groupOf(tool: string): ToolGroup | null {
  for (const [g, tools] of Object.entries(TOOL_GROUPS) as Array<[ToolGroup, readonly string[]]>) {
    if (tools.includes(tool)) return g;
  }
  return null;
}

export interface Decision { allowed: boolean; reason: string }

/**
 * The admission decision for one tool call. Separated from the server so the
 * boundary can be tested without a transport, and so there is exactly one place
 * that decides — a second check somewhere else is how these drift apart.
 */
export function mayCall(tool: string, env: Record<string, string | undefined> = process.env): Decision {
  const group = groupOf(tool);
  if (!group) {
    // Either a typo or a tool added to tools.ts that nobody classified. Both
    // must fail closed: an unclassified tool is not a safe tool.
    return { allowed: false, reason: `"${tool}" is not in any MCP tool group, so it is not exposed` };
  }
  if (!allowedTools(env).has(tool)) {
    return { allowed: false, reason: `the "${group}" tool group is not enabled on this server (set ${GROUP_ENV[group]}=true to allow it)` };
  }
  return { allowed: true, reason: 'ok' };
}

/**
 * Tools defined in tools.ts that no group mentions.
 *
 * Exported so a test can assert the classification stays complete: when someone
 * adds a tool and forgets to classify it, that test fails and tells them, rather
 * than the tool quietly becoming unreachable (or, if this were a denylist,
 * quietly becoming reachable).
 */
export function unclassified(allToolNames: readonly string[]): string[] {
  return allToolNames.filter(n => groupOf(n) === null);
}
