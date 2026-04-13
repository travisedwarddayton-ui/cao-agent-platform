// Bakery Chain LOB — Neo4j Schema
// ~20 store locations, POS/R365 reconciliation, Uber Eats, leases, financial reporting

import { write } from '../driver.js';

const BAKERY_SCHEMA = `
// ── LOB Root ──
MERGE (lob:LOB {name: 'Bakery'})
SET lob.description = 'Cao Bakery & Café — ~20 store locations',
    lob.phase = 1,
    lob.updatedAt = datetime()

// ── Constraints ──
// (run separately — Cypher doesn't allow mixing schema + data ops)
`;

const BAKERY_CONSTRAINTS = [
  `CREATE CONSTRAINT bakery_store_id IF NOT EXISTS
   FOR (s:Store) REQUIRE s.storeNumber IS UNIQUE`,

  `CREATE CONSTRAINT bakery_lease_id IF NOT EXISTS
   FOR (l:Lease) REQUIRE l.leaseId IS UNIQUE`,

  `CREATE INDEX bakery_transaction_date IF NOT EXISTS
   FOR (t:Transaction) ON (t.date, t.storeNumber)`,

  `CREATE INDEX bakery_uber_date IF NOT EXISTS
   FOR (u:UberOrder) ON (u.date, u.storeNumber)`,
];

const BAKERY_SEED = `
MATCH (lob:LOB {name: 'Bakery'})

// ── Employees ──
MERGE (amy:Employee {employeeId: 'amy-001'})
SET amy.name = 'Amy', amy.role = 'Operations Coordinator'
MERGE (lob)-[:HAS_EMPLOYEE]->(amy)

// ── Template: Store node (real stores seeded from POS/R365 data)
MERGE (templateStore:Store {storeNumber: 'TEMPLATE'})
SET templateStore.name = 'Template Store',
    templateStore.address = '',
    templateStore.active = false
MERGE (lob)-[:HAS_STORE]->(templateStore)
`;

export async function initBakerySchema(): Promise<void> {
  // Create constraints/indexes first
  for (const constraint of BAKERY_CONSTRAINTS) {
    await write(constraint);
  }
  // Create LOB root
  await write(BAKERY_SCHEMA);
  // Seed base data
  await write(BAKERY_SEED);
  console.log('[schema] Bakery LOB initialized');
}

// ─── Bakery-specific query helpers ───────────────────────────────────────────

export const BAKERY_QUERIES = {
  /** Create or update a store */
  upsertStore: `
    MATCH (lob:LOB {name: 'Bakery'})
    MERGE (s:Store {storeNumber: $storeNumber})
    SET s.name = $name, s.address = $address, s.active = true, s.updatedAt = datetime()
    MERGE (lob)-[:HAS_STORE]->(s)
    RETURN s`,

  /** Record a daily transaction reconciliation */
  recordTransaction: `
    MATCH (lob:LOB {name: 'Bakery'})-[:HAS_STORE]->(s:Store {storeNumber: $storeNumber})
    CREATE (t:Transaction {
      date: date($date),
      storeNumber: $storeNumber,
      posNetSales: $posNetSales,
      r365NetSales: $r365NetSales,
      variance: $posNetSales - $r365NetSales,
      status: CASE WHEN $posNetSales = $r365NetSales THEN 'auto-approved' ELSE 'flagged' END,
      createdAt: datetime()
    })
    MERGE (s)-[:HAS_TRANSACTION]->(t)
    RETURN t`,

  /** Record an Uber Eats order reconciliation */
  recordUberOrder: `
    MATCH (lob:LOB {name: 'Bakery'})-[:HAS_STORE]->(s:Store {storeNumber: $storeNumber})
    CREATE (u:UberOrder {
      date: date($date),
      storeNumber: $storeNumber,
      grossSales: $grossSales,
      commission: $commission,
      ads: $ads,
      marketing: $marketing,
      netSales: $grossSales - $commission - $ads - $marketing,
      bankDeposit: $bankDeposit,
      discrepancy: ($grossSales - $commission - $ads - $marketing) - $bankDeposit,
      createdAt: datetime()
    })
    MERGE (s)-[:HAS_UBER_ORDER]->(u)
    RETURN u`,

  /** Create or update a lease */
  upsertLease: `
    MATCH (lob:LOB {name: 'Bakery'})-[:HAS_STORE]->(s:Store {storeNumber: $storeNumber})
    MERGE (l:Lease {leaseId: $leaseId})
    SET l.landlord = $landlord,
        l.startDate = date($startDate),
        l.endDate = date($endDate),
        l.notificationDeadline = date($notificationDeadline),
        l.status = $status,
        l.updatedAt = datetime()
    MERGE (s)-[:HAS_LEASE]->(l)
    RETURN l`,

  /** Add a milestone alert to a lease */
  addMilestone: `
    MATCH (l:Lease {leaseId: $leaseId})
    CREATE (m:Milestone {
      type: $type,
      triggerDate: date($triggerDate),
      notified: false,
      createdAt: datetime()
    })
    MERGE (l)-[:HAS_MILESTONE]->(m)
    RETURN m`,

  /** Record a financial report */
  recordReport: `
    MATCH (lob:LOB {name: 'Bakery'})
    CREATE (r:FinancialReport {
      period: $period,
      type: $type,
      source: $source,
      generatedAt: datetime()
    })
    MERGE (lob)-[:HAS_REPORT]->(r)
    RETURN r`,

  /** Get all flagged transactions */
  getFlaggedTransactions: `
    MATCH (lob:LOB {name: 'Bakery'})-[:HAS_STORE]->(s:Store)-[:HAS_TRANSACTION]->(t:Transaction)
    WHERE t.status = 'flagged'
    RETURN s.name AS store, s.storeNumber AS storeNumber, t
    ORDER BY t.date DESC
    LIMIT $limit`,

  /** Get leases approaching deadlines */
  getUpcomingLeaseDeadlines: `
    MATCH (lob:LOB {name: 'Bakery'})-[:HAS_STORE]->(s:Store)-[:HAS_LEASE]->(l:Lease)
    WHERE l.notificationDeadline <= date() + duration({days: $daysAhead})
      AND l.status <> 'renewed'
    RETURN s.name AS store, l
    ORDER BY l.notificationDeadline ASC`,
};
