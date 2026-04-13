// Email — Top-level global subgraph (NOT under any LOB)
// Emails are cross-cutting: each email links to the LOB(s) it relates to via RELATES_TO.
// The email agent gets global access — no LOB scoping.

import { write } from '../driver.js';

const EMAIL_CONSTRAINTS = [
  `CREATE CONSTRAINT email_account_id IF NOT EXISTS
   FOR (ea:EmailAccount) REQUIRE ea.accountId IS UNIQUE`,

  `CREATE CONSTRAINT email_uid IF NOT EXISTS
   FOR (e:Email) REQUIRE e.uid IS UNIQUE`,

  `CREATE INDEX email_received IF NOT EXISTS
   FOR (e:Email) ON (e.receivedAt)`,

  `CREATE INDEX email_urgency IF NOT EXISTS
   FOR (e:Email) ON (e.urgency)`,

  `CREATE INDEX email_business_line IF NOT EXISTS
   FOR (e:Email) ON (e.businessLine)`,

  `CREATE INDEX email_category IF NOT EXISTS
   FOR (e:Email) ON (e.category)`,

  `CREATE INDEX email_is_read IF NOT EXISTS
   FOR (e:Email) ON (e.isRead)`,
];

// Vector index for semantic search — 512 dimensions (Voyage AI voyage-3-lite)
const EMAIL_VECTOR_INDEX = `
  CREATE VECTOR INDEX email_embedding IF NOT EXISTS
  FOR (e:Email) ON (e.embedding)
  OPTIONS {indexConfig: {
    \`vector.dimensions\`: 512,
    \`vector.similarity_function\`: 'cosine'
  }}
`;

const EMAIL_ACCOUNTS_SEED = `
// ── Email Accounts (top-level, no LOB parent) ──
MERGE (a1:EmailAccount {accountId: 'personal'})
SET a1.address = 'Cdevarona5@gmail.com', a1.provider = 'gmail', a1.label = 'Personal', a1.businessLine = 'Personal'

MERGE (a2:EmailAccount {accountId: 'duo-recovery'})
SET a2.address = 'Carlos@duorecovery.com', a2.provider = 'gmail', a2.label = 'Duo Recovery', a2.businessLine = 'Fitness Studios'

MERGE (a3:EmailAccount {accountId: 'rpm-miami'})
SET a3.address = 'Carlos@rpmmiami.com', a3.provider = 'gmail', a3.label = 'RPM Miami', a3.businessLine = 'Property Management'

MERGE (a4:EmailAccount {accountId: 'winin-carlos'})
SET a4.address = 'Cdevarona@wininpr.com', a4.provider = 'gmail', a4.label = 'Winin PR / Carlos', a4.businessLine = 'Sportsbook'

MERGE (a5:EmailAccount {accountId: 'winin-accounting'})
SET a5.address = 'Accounting@wininpr.com', a5.provider = 'gmail', a5.label = 'Winin PR / Accounting', a5.businessLine = 'Sportsbook'

MERGE (a6:EmailAccount {accountId: 'cao-bakery'})
SET a6.address = 'Carlos@caobakerycafe.com', a6.provider = 'gmail', a6.label = 'Cao Bakery & Café', a6.businessLine = 'Bakery'

MERGE (a7:EmailAccount {accountId: 'cao-bakery-yvette'})
SET a7.address = 'Yvette@caobakerycafe.com', a7.provider = 'gmail', a7.label = 'Cao Bakery (Yvette)', a7.businessLine = 'Bakery'

MERGE (a8:EmailAccount {accountId: 'winin-gsantana'})
SET a8.address = 'gsantana@wininpr.com', a8.provider = 'gmail', a8.label = 'Winin (G. Santana)', a8.businessLine = 'Sportsbook'
`;

// Remove old LOB→EmailAccount edges if they exist (migration from previous schema)
const MIGRATE_OLD_EDGES = `
MATCH (lob:LOB)-[r:HAS_EMAIL_ACCOUNT]->(ea:EmailAccount)
DELETE r
`;

export async function initEmailSchema(): Promise<void> {
  for (const constraint of EMAIL_CONSTRAINTS) {
    await write(constraint);
  }
  // Vector index — may fail on Neo4j < 5.11, catch and warn
  try {
    await write(EMAIL_VECTOR_INDEX);
  } catch (err: any) {
    console.warn('[schema] Vector index creation skipped (requires Neo4j 5.11+):', err.message);
  }
  await write(EMAIL_ACCOUNTS_SEED);
  // Clean up old LOB edges
  try {
    await write(MIGRATE_OLD_EDGES);
  } catch { /* no-op if none exist */ }
  console.log('[schema] Email (global) schema initialized');
}

export const EMAIL_QUERIES = {
  /** Store a triaged email — global, not LOB-scoped */
  recordEmail: `
    MATCH (ea:EmailAccount {accountId: $accountId})
    MERGE (e:Email {uid: $uid})
    SET e.subject = $subject,
        e.from = $from,
        e.fromName = $fromName,
        e.receivedAt = datetime($receivedAt),
        e.urgency = $urgency,
        e.category = $category,
        e.businessLine = $businessLine,
        e.actionRequired = $actionRequired,
        e.summary = $summary,
        e.isRead = $isRead,
        e.updatedAt = datetime()
    MERGE (ea)-[:HAS_EMAIL]->(e)
    RETURN e`,

  /** Store embedding vector on an email */
  setEmbedding: `
    MATCH (e:Email {uid: $uid})
    SET e.embedding = $embedding
    RETURN e.uid AS uid`,

  /** Link an email to one or more LOBs via RELATES_TO */
  linkToLOB: `
    MATCH (e:Email {uid: $uid})
    MATCH (lob:LOB {name: $lobName})
    MERGE (e)-[:RELATES_TO]->(lob)
    RETURN e.uid AS uid, lob.name AS lob`,

  /** Record an attachment */
  recordAttachment: `
    MATCH (e:Email {uid: $emailUid})
    CREATE (a:Attachment {
      filename: $filename,
      type: $type,
      extractedTo: $extractedTo,
      createdAt: datetime()
    })
    MERGE (e)-[:HAS_ATTACHMENT]->(a)
    RETURN a`,

  /** Record a WhatsApp notification */
  recordNotification: `
    MATCH (e:Email {uid: $emailUid})
    CREATE (n:Notification {
      channel: $channel,
      sentAt: datetime(),
      escalated: $escalated
    })
    MERGE (e)-[:TRIGGERED]->(n)
    RETURN n`,

  /** Get urgent/unread emails — global across all accounts */
  getUrgentEmails: `
    MATCH (ea:EmailAccount)-[:HAS_EMAIL]->(e:Email)
    WHERE e.urgency IN ['urgent', 'high'] AND e.isRead = false
    RETURN ea.label AS account, ea.accountId AS accountId, e
    ORDER BY e.receivedAt DESC
    LIMIT $limit`,

  /** Get email counts by business line — global */
  getCountsByBusinessLine: `
    MATCH (ea:EmailAccount)-[:HAS_EMAIL]->(e:Email)
    WHERE e.isRead = false
    RETURN e.businessLine AS businessLine, count(e) AS unread
    ORDER BY unread DESC`,

  /** Get emails by account */
  getEmailsByAccount: `
    MATCH (ea:EmailAccount {accountId: $accountId})-[:HAS_EMAIL]->(e:Email)
    RETURN e
    ORDER BY e.receivedAt DESC
    LIMIT $limit`,

  /** Get emails that relate to a specific LOB */
  getEmailsByLOB: `
    MATCH (e:Email)-[:RELATES_TO]->(lob:LOB {name: $lobName})
    MATCH (ea:EmailAccount)-[:HAS_EMAIL]->(e)
    RETURN ea.label AS account, e
    ORDER BY e.receivedAt DESC
    LIMIT $limit`,

  /** Semantic search — find similar emails by vector */
  semanticSearch: `
    CALL db.index.vector.queryNodes('email_embedding', $topK, $queryVector)
    YIELD node AS e, score
    MATCH (ea:EmailAccount)-[:HAS_EMAIL]->(e)
    RETURN ea.label AS account, e, score
    ORDER BY score DESC`,

  /** Semantic search scoped to a specific LOB */
  semanticSearchByLOB: `
    CALL db.index.vector.queryNodes('email_embedding', $topK, $queryVector)
    YIELD node AS e, score
    MATCH (e)-[:RELATES_TO]->(lob:LOB {name: $lobName})
    MATCH (ea:EmailAccount)-[:HAS_EMAIL]->(e)
    RETURN ea.label AS account, e, score
    ORDER BY score DESC`,
};
