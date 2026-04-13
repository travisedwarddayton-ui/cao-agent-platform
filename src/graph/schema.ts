// Master schema initializer — creates all LOB subgraphs in Neo4j
// Called once on server startup. Safe to re-run (all ops are MERGE/idempotent).

import { initBakerySchema } from './schemas/bakery.js';
import { initSportsbookSchema } from './schemas/sportsbook.js';
import { initExecutiveSchema } from './schemas/executive.js';
import { initPropertySchema } from './schemas/property.js';
import { initFitnessSchema } from './schemas/fitness.js';

export async function initAllSchemas(): Promise<void> {
  console.log('[schema] Initializing Neo4j LOB schemas...');

  // Phase 1 — active LOBs
  await initBakerySchema();
  await initSportsbookSchema();
  await initExecutiveSchema();

  // Phase 2 — stub LOBs (root nodes + constraints only)
  await initPropertySchema();
  await initFitnessSchema();

  console.log('[schema] All LOB schemas initialized.');
}
