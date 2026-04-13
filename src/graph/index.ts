// Graph module — public API
// Re-exports driver, LOB client, global client, enforcer, embeddings, and schema init

export { getDriver, getSession, query, write, writeQuery, closeDriver } from './driver.js';
export { LOBClient, GlobalClient, AGENT_LOB_MAP, bakeryClient, sportsbookClient, emailClient, financeClient, propertyClient, fitnessClient, allLOBClient } from './lob-client.js';
export type { LOBName } from './lob-client.js';
export { initAllSchemas } from './schema.js';

// Schema enforcement
export { validateNode, validateLabel, validateNodeProperties, validateRelationship, getSchemaReport, SchemaViolationError } from './enforcer.js';
export type { NodeSchema, RelationshipSchema } from './enforcer.js';

// Embeddings
export { embedEmail, embedEmailsBatch, searchSimilarEmails, backfillEmbeddings, generateEmbedding, buildEmbeddingText } from './embeddings.js';

// Community detection
export { canRunCommunityDetection, detectCommunities, getCachedCommunities } from './communities.js';
export type { CommunityTopic } from './communities.js';

// Schema query constants
export { BAKERY_QUERIES } from './schemas/bakery.js';
export { SPORTSBOOK_QUERIES } from './schemas/sportsbook.js';
export { EXECUTIVE_QUERIES } from './schemas/executive.js';
export { PROPERTY_QUERIES } from './schemas/property.js';
export { FITNESS_QUERIES } from './schemas/fitness.js';
export { EMAIL_QUERIES } from './schemas/email.js';
