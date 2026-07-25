// What an MCP client can and cannot reach.
//
// Every other caller of executeTool is inside this box — the web UI behind a
// session, WhatsApp behind a paired device. An MCP client is not: it is Claude,
// driven by whoever is typing, and in the remote case it arrives from
// Anthropic's servers over the public internet.
//
// So the property these tests hold is not "the right tools work" but "the wrong
// tools cannot be reached, including ones that do not exist yet". A denylist
// would pass on the day it was written and fail silently the first time someone
// added a tool. The completeness test at the bottom is the one that catches that.

import { describe, it, expect, vi } from 'vitest';
import {
  TOOL_GROUPS, GROUP_ENV, enabledGroups, allowedTools, groupOf, mayCall, unclassified,
} from '../src/mcp/allowlist.js';

vi.mock('../src/agents/tools.js', () => ({
  AGENT_TOOLS: {},
  executeTool: vi.fn(async () => ({})),
}));

const env = (over: Record<string, string> = {}) => ({ ...over });

describe('default posture', () => {
  it('exposes business aggregates and the warehouse, nothing else', () => {
    // warehouse IS the data — the fixed-shape tools only cover anticipated
    // questions. Both carry company figures, no personal data.
    expect(enabledGroups(env())).toEqual(['business', 'warehouse']);
  });

  it('does not expose employees, sportsbook customers, or the mailbox by default', () => {
    const allowed = allowedTools(env());
    for (const t of [...TOOL_GROUPS.staff, ...TOOL_GROUPS.sportsbook, ...TOOL_GROUPS.email, ...TOOL_GROUPS.memory]) {
      expect(allowed.has(t), t).toBe(false);
    }
  });

  it('lets a sensitive group be turned on ONE at a time', () => {
    // Enabling staff must not drag sportsbook or email along with it.
    const g = enabledGroups(env({ MCP_ENABLE_STAFF: 'true' }));
    expect(g).toContain('staff');
    expect(g).not.toContain('sportsbook');
    expect(g).not.toContain('email');
  });

  it('treats any value other than "true" as off', () => {
    // "1", "yes" and "TRUE" are the classic ways a flag is accidentally on.
    for (const v of ['1', 'yes', 'TRUE', 'on', '']) {
      expect(enabledGroups(env({ MCP_ENABLE_EMAIL: v })), v).not.toContain('email');
    }
  });

  it('can disable a default group explicitly', () => {
    expect(enabledGroups(env({ MCP_ENABLE_BUSINESS: 'false' }))).toEqual(['warehouse']);
    expect(enabledGroups(env({ MCP_ENABLE_BUSINESS: 'false', MCP_ENABLE_WAREHOUSE: 'false' }))).toEqual([]);
  });
});

describe('mayCall — the admission decision', () => {
  it('allows a business tool', () => {
    expect(mayCall('get_location_ranking', env()).allowed).toBe(true);
  });

  it('refuses a real tool whose group is off, and says how to enable it', () => {
    const d = mayCall('list_employees', env());
    expect(d.allowed).toBe(false);
    expect(d.reason).toContain(GROUP_ENV.staff);
  });

  it('allows it once that group is on', () => {
    expect(mayCall('list_employees', env({ MCP_ENABLE_STAFF: 'true' })).allowed).toBe(true);
  });

  it('FAILS CLOSED on a tool in no group at all', () => {
    // This is the case that matters: a tool added to tools.ts that nobody
    // classified. An unclassified tool is not a safe tool.
    const d = mayCall('get_something_invented_later', env());
    expect(d.allowed).toBe(false);
    expect(d.reason).toMatch(/not in any MCP tool group/);
  });

  it('fails closed on garbage input', () => {
    for (const bad of ['', '../../etc/passwd', 'executeTool', '__proto__']) {
      expect(mayCall(bad, env()).allowed, bad).toBe(false);
    }
  });

  it('never allows anything when every group is off', () => {
    const allOff = Object.fromEntries(Object.values(GROUP_ENV).map(k => [k, 'false']));
    for (const t of Object.values(TOOL_GROUPS).flat()) {
      expect(mayCall(t, allOff).allowed, t).toBe(false);
    }
  });
});

describe('the groups themselves', () => {
  it('assigns every tool to exactly ONE group', () => {
    // Overlap would make a tool reachable through a group someone thought they
    // had turned off.
    const all = Object.values(TOOL_GROUPS).flat();
    expect(new Set(all).size).toBe(all.length);
  });

  it('has an env switch for every group', () => {
    for (const g of Object.keys(TOOL_GROUPS)) {
      expect(GROUP_ENV[g as keyof typeof GROUP_ENV], g).toBeTruthy();
    }
  });

  it('keeps personal data out of the business group', () => {
    // The business group is the one that is on by default, so this is the line
    // that decides what a fresh install exposes.
    const onByDefault = [...TOOL_GROUPS.business, ...TOOL_GROUPS.warehouse].join(' ');
    for (const word of ['employee', 'winin_deposit', 'search_emails', 'inbox', 'clocked_in', 'past_conversations']) {
      expect(onByDefault, word).not.toContain(word);
    }
  });

  it('groupOf agrees with the tables', () => {
    expect(groupOf('get_revenue_trend')).toBe('business');
    expect(groupOf('get_inbox')).toBe('email');
    expect(groupOf('list_winin_deposits')).toBe('sportsbook');
    expect(groupOf('nope')).toBeNull();
  });
});

describe('classification stays complete as tools.ts grows', () => {
  it('reports a tool that exists but was never classified', () => {
    expect(unclassified(['get_revenue_trend', 'brand_new_tool'])).toEqual(['brand_new_tool']);
    expect(unclassified(['get_revenue_trend'])).toEqual([]);
  });

  it('every tool defined in tools.ts is classified', async () => {
    // Reads the real source rather than the mocked module: this test exists to
    // fail on the day someone adds a tool and forgets to place it, which a mock
    // would hide.
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/agents/tools.ts', import.meta.url), 'utf8')
      + readFileSync(new URL('../src/mcp/warehouse-tools.ts', import.meta.url), 'utf8');
    const names = [...src.matchAll(/^    name: '([a-z0-9_]+)',/gm)].map(m => m[1]);
    expect(names.length).toBeGreaterThan(30);       // guard the regex itself
    expect(unclassified([...new Set(names)])).toEqual([]);
  });
});

describe('the warehouse tools', () => {
  it('are reachable by default — they ARE the data', () => {
    expect(mayCall('list_cao_tables', env()).allowed).toBe(true);
    expect(mayCall('query_cao_warehouse', env()).allowed).toBe(true);
  });

  it('can be switched off on their own', () => {
    const off = env({ MCP_ENABLE_WAREHOUSE: 'false' });
    expect(mayCall('query_cao_warehouse', off).allowed).toBe(false);
    // ...without taking the fixed-shape tools with them.
    expect(mayCall('get_location_ranking', off).allowed).toBe(true);
  });

  it('sit in their own group, not folded into business', () => {
    expect(groupOf('query_cao_warehouse')).toBe('warehouse');
    expect(TOOL_GROUPS.business).not.toContain('query_cao_warehouse');
  });
});
