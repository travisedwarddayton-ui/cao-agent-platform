// Sportsbook (Winin) LOB — Neo4j Schema
// Puerto Rico sportsbook: ATH Móvil deposits, customer accounts, 24/7 ops

import { write } from '../driver.js';

const SPORTSBOOK_SCHEMA = `
MERGE (lob:LOB {name: 'Sportsbook'})
SET lob.description = 'Winin Sportsbook — Puerto Rico',
    lob.phase = 1,
    lob.updatedAt = datetime()
`;

const SPORTSBOOK_CONSTRAINTS = [
  `CREATE CONSTRAINT sportsbook_customer_id IF NOT EXISTS
   FOR (c:Customer) REQUIRE c.accountId IS UNIQUE`,

  `CREATE CONSTRAINT sportsbook_deposit_id IF NOT EXISTS
   FOR (d:Deposit) REQUIRE d.depositId IS UNIQUE`,

  `CREATE INDEX sportsbook_deposit_timestamp IF NOT EXISTS
   FOR (d:Deposit) ON (d.timestamp)`,

  `CREATE INDEX sportsbook_customer_phone IF NOT EXISTS
   FOR (c:Customer) ON (c.phone)`,

  // Compliance subgraph
  `CREATE CONSTRAINT compliance_source_id IF NOT EXISTS
   FOR (s:ComplianceSource) REQUIRE s.id IS UNIQUE`,

  `CREATE CONSTRAINT compliance_item_id IF NOT EXISTS
   FOR (i:ComplianceItem) REQUIRE i.id IS UNIQUE`,

  `CREATE INDEX compliance_item_published IF NOT EXISTS
   FOR (i:ComplianceItem) ON (i.publishedAt)`,

  `CREATE INDEX compliance_item_severity IF NOT EXISTS
   FOR (i:ComplianceItem) ON (i.severity)`,

  `CREATE INDEX compliance_deadline_due IF NOT EXISTS
   FOR (d:Deadline) ON (d.dueDate)`,
];

const SPORTSBOOK_SEED = `
MATCH (lob:LOB {name: 'Sportsbook'})

// ── Validation Rules ──
MERGE (r1:ValidationRule {ruleId: 'phone-match'})
SET r1.type = 'deposit-verification',
    r1.description = 'Deposit phone number must match account holder phone. Mismatch → flag for manual review.'
MERGE (lob)-[:HAS_DEPOSIT_RULE]->(r1)

MERGE (r2:ValidationRule {ruleId: 'amount-limit'})
SET r2.type = 'deposit-limit',
    r2.description = 'Flag deposits exceeding configurable threshold for AML review.'
MERGE (lob)-[:HAS_DEPOSIT_RULE]->(r2)
`;

export async function initSportsbookSchema(): Promise<void> {
  for (const constraint of SPORTSBOOK_CONSTRAINTS) {
    await write(constraint);
  }
  await write(SPORTSBOOK_SCHEMA);
  await write(SPORTSBOOK_SEED);
  console.log('[schema] Sportsbook LOB initialized');
}

export const SPORTSBOOK_QUERIES = {
  /** Register or update a customer account */
  upsertCustomer: `
    MATCH (lob:LOB {name: 'Sportsbook'})
    MERGE (c:Customer {accountId: $accountId})
    SET c.name = $name, c.phone = $phone, c.updatedAt = datetime()
    MERGE (lob)-[:HAS_CUSTOMER]->(c)
    RETURN c`,

  /** Record an ATH Móvil deposit */
  recordDeposit: `
    MATCH (lob:LOB {name: 'Sportsbook'})-[:HAS_CUSTOMER]->(c:Customer {accountId: $accountId})
    CREATE (d:Deposit {
      depositId: $depositId,
      amount: $amount,
      timestamp: datetime($timestamp),
      method: $method,
      phone: $phone,
      status: CASE WHEN c.phone = $phone THEN 'auto-approved' ELSE 'flagged' END,
      verifiedAt: CASE WHEN c.phone = $phone THEN datetime() ELSE null END,
      createdAt: datetime()
    })
    MERGE (c)-[:MADE_DEPOSIT]->(d)
    RETURN d`,

  /** Approve a flagged deposit after manual review */
  approveDeposit: `
    MATCH (d:Deposit {depositId: $depositId})
    SET d.status = 'approved', d.verifiedAt = datetime(), d.reviewedBy = $reviewedBy
    RETURN d`,

  /** Record daily ops log */
  recordOpsLog: `
    MATCH (lob:LOB {name: 'Sportsbook'})
    CREATE (o:OpsLog {
      date: date($date),
      depositsProcessed: $depositsProcessed,
      autoApproved: $autoApproved,
      flagged: $flagged,
      createdAt: datetime()
    })
    MERGE (lob)-[:HAS_OPERATIONS_LOG]->(o)
    RETURN o`,

  /** Get flagged deposits awaiting review */
  getFlaggedDeposits: `
    MATCH (lob:LOB {name: 'Sportsbook'})-[:HAS_CUSTOMER]->(c:Customer)-[:MADE_DEPOSIT]->(d:Deposit)
    WHERE d.status = 'flagged'
    RETURN c.name AS customer, c.phone AS customerPhone, d
    ORDER BY d.timestamp DESC
    LIMIT $limit`,

  /** Get deposit volume for a date range */
  getDepositVolume: `
    MATCH (lob:LOB {name: 'Sportsbook'})-[:HAS_OPERATIONS_LOG]->(o:OpsLog)
    WHERE o.date >= date($startDate) AND o.date <= date($endDate)
    RETURN o
    ORDER BY o.date ASC`,
};
