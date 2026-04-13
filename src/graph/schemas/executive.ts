// Executive Operations LOB — Neo4j Schema
// Cross-business coordination, triage rules, notifications, dashboards
// NOTE: Email accounts and emails are now in the global email schema (email.ts),
// NOT under this LOB. This LOB handles coordination and triage logic only.

import { write } from '../driver.js';

const EXECUTIVE_SCHEMA = `
MERGE (lob:LOB {name: 'Executive Operations'})
SET lob.description = 'Cross-business coordination, triage rules, executive dashboards',
    lob.phase = 1,
    lob.updatedAt = datetime()
`;

const EXECUTIVE_CONSTRAINTS = [
  `CREATE CONSTRAINT exec_triage_rule_id IF NOT EXISTS
   FOR (tr:TriageRule) REQUIRE tr.ruleId IS UNIQUE`,
];

const EXECUTIVE_SEED = `
MATCH (lob:LOB {name: 'Executive Operations'})

// ── Triage Rules ──
MERGE (tr1:TriageRule {ruleId: 'urgent-legal'})
SET tr1.category = 'Legal', tr1.urgencyLevel = 'urgent', tr1.action = 'WhatsApp + dashboard alert'
MERGE (lob)-[:HAS_TRIAGE_RULE]->(tr1)

MERGE (tr2:TriageRule {ruleId: 'urgent-financial'})
SET tr2.category = 'Financial', tr2.urgencyLevel = 'urgent', tr2.action = 'WhatsApp + dashboard alert'
MERGE (lob)-[:HAS_TRIAGE_RULE]->(tr2)

MERGE (tr3:TriageRule {ruleId: 'high-operations'})
SET tr3.category = 'Operations', tr3.urgencyLevel = 'high', tr3.action = 'Dashboard highlight'
MERGE (lob)-[:HAS_TRIAGE_RULE]->(tr3)

MERGE (tr4:TriageRule {ruleId: 'normal-vendor'})
SET tr4.category = 'Vendor', tr4.urgencyLevel = 'normal', tr4.action = 'Categorize and file'
MERGE (lob)-[:HAS_TRIAGE_RULE]->(tr4)
`;

export async function initExecutiveSchema(): Promise<void> {
  for (const constraint of EXECUTIVE_CONSTRAINTS) {
    await write(constraint);
  }
  await write(EXECUTIVE_SCHEMA);
  await write(EXECUTIVE_SEED);
  console.log('[schema] Executive Operations LOB initialized');
}

export const EXECUTIVE_QUERIES = {
  /** Get all triage rules */
  getTriageRules: `
    MATCH (lob:LOB {name: 'Executive Operations'})-[:HAS_TRIAGE_RULE]->(tr:TriageRule)
    RETURN tr
    ORDER BY tr.urgencyLevel ASC`,

  /** Add or update a triage rule */
  upsertTriageRule: `
    MATCH (lob:LOB {name: 'Executive Operations'})
    MERGE (tr:TriageRule {ruleId: $ruleId})
    SET tr.category = $category, tr.urgencyLevel = $urgencyLevel, tr.action = $action
    MERGE (lob)-[:HAS_TRIAGE_RULE]->(tr)
    RETURN tr`,
};
