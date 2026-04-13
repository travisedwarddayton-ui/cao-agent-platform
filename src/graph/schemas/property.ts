// Property Management LOB — Neo4j Schema (Phase 2)
// Rent collection, lease renewals, tenant tracking

import { write } from '../driver.js';

const PROPERTY_SCHEMA = `
MERGE (lob:LOB {name: 'Property Management'})
SET lob.description = 'RPM Miami — rent collection autopilot, lease renewals, tenant tracking',
    lob.phase = 2,
    lob.updatedAt = datetime()
`;

const PROPERTY_CONSTRAINTS = [
  `CREATE CONSTRAINT property_id IF NOT EXISTS
   FOR (p:Property) REQUIRE p.propertyId IS UNIQUE`,

  `CREATE CONSTRAINT tenant_id IF NOT EXISTS
   FOR (t:Tenant) REQUIRE t.tenantId IS UNIQUE`,

  `CREATE INDEX rent_payment_due IF NOT EXISTS
   FOR (rp:RentPayment) ON (rp.dueDate)`,
];

const PROPERTY_SEED = `
MATCH (lob:LOB {name: 'Property Management'})
SET lob.status = 'pending'
`;

export async function initPropertySchema(): Promise<void> {
  for (const constraint of PROPERTY_CONSTRAINTS) {
    await write(constraint);
  }
  await write(PROPERTY_SCHEMA);
  await write(PROPERTY_SEED);
  console.log('[schema] Property Management LOB initialized');
}

export const PROPERTY_QUERIES = {
  /** Create or update a property */
  upsertProperty: `
    MATCH (lob:LOB {name: 'Property Management'})
    MERGE (p:Property {propertyId: $propertyId})
    SET p.address = $address, p.type = $type, p.units = $units, p.updatedAt = datetime()
    MERGE (lob)-[:HAS_PROPERTY]->(p)
    RETURN p`,

  /** Add a tenant to a property */
  upsertTenant: `
    MATCH (lob:LOB {name: 'Property Management'})-[:HAS_PROPERTY]->(p:Property {propertyId: $propertyId})
    MERGE (t:Tenant {tenantId: $tenantId})
    SET t.name = $name,
        t.leaseStart = date($leaseStart),
        t.leaseEnd = date($leaseEnd),
        t.rentAmount = $rentAmount,
        t.updatedAt = datetime()
    MERGE (p)-[:HAS_TENANT]->(t)
    RETURN t`,

  /** Record a rent payment */
  recordPayment: `
    MATCH (t:Tenant {tenantId: $tenantId})
    CREATE (rp:RentPayment {
      amount: $amount,
      dueDate: date($dueDate),
      paidDate: CASE WHEN $paidDate IS NOT NULL THEN date($paidDate) ELSE null END,
      status: $status,
      createdAt: datetime()
    })
    MERGE (t)-[:MADE_PAYMENT]->(rp)
    RETURN rp`,

  /** Add a lease to a property */
  upsertPropertyLease: `
    MATCH (lob:LOB {name: 'Property Management'})-[:HAS_PROPERTY]->(p:Property {propertyId: $propertyId})
    MERGE (pl:PropertyLease {leaseId: $leaseId})
    SET pl.startDate = date($startDate),
        pl.endDate = date($endDate),
        pl.renewalStatus = $renewalStatus,
        pl.updatedAt = datetime()
    MERGE (p)-[:HAS_LEASE]->(pl)
    RETURN pl`,

  /** Get overdue rent payments */
  getOverduePayments: `
    MATCH (lob:LOB {name: 'Property Management'})-[:HAS_PROPERTY]->(p:Property)-[:HAS_TENANT]->(t:Tenant)-[:MADE_PAYMENT]->(rp:RentPayment)
    WHERE rp.status = 'overdue'
    RETURN p.address AS property, t.name AS tenant, rp
    ORDER BY rp.dueDate ASC`,

  /** Get upcoming lease renewals */
  getUpcomingRenewals: `
    MATCH (lob:LOB {name: 'Property Management'})-[:HAS_PROPERTY]->(p:Property)-[:HAS_LEASE]->(pl:PropertyLease)
    WHERE pl.endDate <= date() + duration({days: $daysAhead})
      AND pl.renewalStatus <> 'renewed'
    RETURN p.address AS property, pl
    ORDER BY pl.endDate ASC`,
};
