// Fitness Studios LOB — Neo4j Schema (Phase 2)
// Member tracking, conversion dashboard, churn analysis

import { write } from '../driver.js';

const FITNESS_SCHEMA = `
MERGE (lob:LOB {name: 'Fitness Studios'})
SET lob.description = 'Duo Recovery — member tracking, conversion dashboard, churn analysis',
    lob.phase = 2,
    lob.updatedAt = datetime()
`;

const FITNESS_CONSTRAINTS = [
  `CREATE CONSTRAINT studio_location_id IF NOT EXISTS
   FOR (sl:StudioLocation) REQUIRE sl.locationId IS UNIQUE`,

  `CREATE CONSTRAINT member_id IF NOT EXISTS
   FOR (m:Member) REQUIRE m.memberId IS UNIQUE`,

  `CREATE INDEX member_status IF NOT EXISTS
   FOR (m:Member) ON (m.status)`,
];

const FITNESS_SEED = `
MATCH (lob:LOB {name: 'Fitness Studios'})
SET lob.status = 'pending'
`;

export async function initFitnessSchema(): Promise<void> {
  for (const constraint of FITNESS_CONSTRAINTS) {
    await write(constraint);
  }
  await write(FITNESS_SCHEMA);
  await write(FITNESS_SEED);
  console.log('[schema] Fitness Studios LOB initialized');
}

export const FITNESS_QUERIES = {
  /** Create or update a studio location */
  upsertLocation: `
    MATCH (lob:LOB {name: 'Fitness Studios'})
    MERGE (sl:StudioLocation {locationId: $locationId})
    SET sl.name = $name, sl.address = $address, sl.updatedAt = datetime()
    MERGE (lob)-[:HAS_LOCATION]->(sl)
    RETURN sl`,

  /** Register or update a member */
  upsertMember: `
    MATCH (lob:LOB {name: 'Fitness Studios'})-[:HAS_LOCATION]->(sl:StudioLocation {locationId: $locationId})
    MERGE (m:Member {memberId: $memberId})
    SET m.name = $name,
        m.joinDate = date($joinDate),
        m.plan = $plan,
        m.status = $status,
        m.churnRisk = $churnRisk,
        m.updatedAt = datetime()
    MERGE (sl)-[:HAS_MEMBER]->(m)
    RETURN m`,

  /** Create a subscription plan */
  upsertSubscription: `
    MATCH (lob:LOB {name: 'Fitness Studios'})
    MERGE (sub:Subscription {planId: $planId})
    SET sub.plan = $plan,
        sub.price = $price,
        sub.billingCycle = $billingCycle,
        sub.updatedAt = datetime()
    MERGE (lob)-[:HAS_SUBSCRIPTION]->(sub)
    RETURN sub`,

  /** Record conversion metrics for a period */
  recordMetric: `
    MATCH (lob:LOB {name: 'Fitness Studios'})
    CREATE (cm:ConversionMetric {
      period: $period,
      trials: $trials,
      conversions: $conversions,
      churnRate: $churnRate,
      createdAt: datetime()
    })
    MERGE (lob)-[:HAS_METRIC]->(cm)
    RETURN cm`,

  /** Get members at risk of churning */
  getChurnRiskMembers: `
    MATCH (lob:LOB {name: 'Fitness Studios'})-[:HAS_LOCATION]->(sl:StudioLocation)-[:HAS_MEMBER]->(m:Member)
    WHERE m.churnRisk >= $threshold AND m.status = 'active'
    RETURN sl.name AS location, m
    ORDER BY m.churnRisk DESC
    LIMIT $limit`,

  /** Get conversion trends */
  getConversionTrends: `
    MATCH (lob:LOB {name: 'Fitness Studios'})-[:HAS_METRIC]->(cm:ConversionMetric)
    RETURN cm
    ORDER BY cm.period DESC
    LIMIT $limit`,
};
