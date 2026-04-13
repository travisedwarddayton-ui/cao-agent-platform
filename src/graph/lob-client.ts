// LOB-scoped Neo4j client
// Each agent gets an instance scoped to one or more LOBs.
// All queries are automatically anchored to the LOB root node(s),
// enforcing logical isolation between business lines.
//
// The email agent is special: it gets a GlobalClient with no LOB scoping,
// because emails are cross-cutting and live outside any single LOB.

import { query, write } from './driver.js';

export type LOBName =
  | 'Bakery'
  | 'Sportsbook'
  | 'Executive Operations'
  | 'Property Management'
  | 'Fitness Studios';

export class LOBClient {
  readonly lobs: LOBName[];

  constructor(lobs: LOBName | LOBName[]) {
    this.lobs = Array.isArray(lobs) ? lobs : [lobs];
  }

  /** Run a read query scoped to this client's LOB(s). Injects $lobs param. */
  async query<T = Record<string, any>>(
    cypher: string,
    params: Record<string, any> = {},
  ): Promise<T[]> {
    return query<T>(cypher, { ...params, lobs: this.lobs });
  }

  /** Run a write query scoped to this client's LOB(s). Injects $lobs param. */
  async write(
    cypher: string,
    params: Record<string, any> = {},
  ): Promise<void> {
    return write(cypher, { ...params, lobs: this.lobs });
  }

  /** Get the LOB root node(s) for this client */
  async getRoots(): Promise<Record<string, any>[]> {
    return this.query(
      `MATCH (lob:LOB) WHERE lob.name IN $lobs RETURN lob`,
    );
  }

  /** Generic: get all nodes of a label connected to this LOB */
  async getChildren(label: string, limit = 50): Promise<Record<string, any>[]> {
    return this.query(
      `MATCH (lob:LOB)-[*1..2]->(n:${label})
       WHERE lob.name IN $lobs
       RETURN n
       LIMIT $limit`,
      { limit },
    );
  }
}

/**
 * Global client — no LOB scoping. Used by the email agent
 * for cross-cutting access to all email data.
 */
export class GlobalClient {
  /** Run a read query with no LOB scope */
  async query<T = Record<string, any>>(
    cypher: string,
    params: Record<string, any> = {},
  ): Promise<T[]> {
    return query<T>(cypher, params);
  }

  /** Run a write query with no LOB scope */
  async write(
    cypher: string,
    params: Record<string, any> = {},
  ): Promise<void> {
    return write(cypher, params);
  }
}

// ─── Pre-built clients per agent ─────────────────────────────────────────────

/** Operations agent — bakery only */
export const bakeryClient = new LOBClient('Bakery');

/** Sportsbook agent — sportsbook only */
export const sportsbookClient = new LOBClient('Sportsbook');

/** Email agent — global access, no LOB scoping */
export const emailClient = new GlobalClient();

/** Finance agent — bakery + sportsbook */
export const financeClient = new LOBClient(['Bakery', 'Sportsbook']);

/** Property management agent (Phase 2) */
export const propertyClient = new LOBClient('Property Management');

/** Fitness agent (Phase 2) */
export const fitnessClient = new LOBClient('Fitness Studios');

/** Cross-LOB clients for workflows, reports, assistant */
export const allLOBClient = new LOBClient([
  'Bakery',
  'Sportsbook',
  'Executive Operations',
  'Property Management',
  'Fitness Studios',
]);

// Map agent names to their scoped client
export const AGENT_LOB_MAP: Record<string, LOBClient | GlobalClient> = {
  operations: bakeryClient,
  sportsbook: sportsbookClient,
  email: emailClient,
  finance: financeClient,
  workflows: allLOBClient,
  reports: allLOBClient,
  assistant: allLOBClient,
};
