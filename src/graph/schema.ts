// Master schema initializer — creates all LOB subgraphs + global email schema
// Called once on server startup. Safe to re-run (all ops are MERGE/idempotent).
// Schema is enforced via enforcer.ts — no ad-hoc labels or relationships allowed.

import { initBakerySchema } from './schemas/bakery.js';
import { initSportsbookSchema } from './schemas/sportsbook.js';
import { initExecutiveSchema } from './schemas/executive.js';
import { initPropertySchema } from './schemas/property.js';
import { initFitnessSchema } from './schemas/fitness.js';
import { initEmailSchema } from './schemas/email.js';
import { initR365Schema } from '../r365/embeddings.js';
import { initToastSchema } from '../toast/schema.js';
import { initConversationSchema } from '../conversations/store.js';
import { getSchemaReport } from './enforcer.js';

export async function initAllSchemas(): Promise<void> {
  console.log('[schema] Initializing Neo4j schemas...');

  // Global schemas (not LOB-scoped)
  await initEmailSchema();
  await initToastSchema();
  await initR365Schema();
  await initConversationSchema();

  // Phase 1 — active LOBs
  await initBakerySchema();
  await initSportsbookSchema();
  await initExecutiveSchema();

  // Phase 2 — stub LOBs (root nodes + constraints only)
  await initPropertySchema();
  await initFitnessSchema();

  console.log('[schema] All schemas initialized.');
  console.log(getSchemaReport());
}
