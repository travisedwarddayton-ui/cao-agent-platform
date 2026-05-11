// Email — Top-level global subgraph (NOT under any LOB)
// Accounts are registered dynamically when users log in — no hardcoded seed data.
// Each user owns their accounts via (:User)-[:OWNS_ACCOUNT]->(:EmailAccount).
// Emails link to LOB(s) via [:RELATES_TO].

import { write } from '../driver.js';

const EMAIL_CONSTRAINTS = [
  `CREATE CONSTRAINT user_id IF NOT EXISTS
   FOR (u:User) REQUIRE u.userId IS UNIQUE`,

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

  `CREATE INDEX user_email IF NOT EXISTS
   FOR (u:User) ON (u.email)`,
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

export async function initEmailSchema(): Promise<void> {
  for (const constraint of EMAIL_CONSTRAINTS) {
    await write(constraint);
  }
  try {
    await write(EMAIL_VECTOR_INDEX);
  } catch (err: any) {
    console.warn('[schema] Vector index creation skipped (requires Neo4j 5.11+):', err.message);
  }
  console.log('[schema] Email (global) schema initialized');
}

export const EMAIL_QUERIES = {
  // ─── User & Account Registration ────────────────────────────────────────────

  /** Register or update a user on login */
  registerUser: `
    MERGE (u:User {userId: $userId})
    SET u.email = $email,
        u.name = $name,
        u.picture = $picture,
        u.lastLoginAt = datetime(),
        u.createdAt = coalesce(u.createdAt, datetime())
    RETURN u`,

  /** Register an email account and link to user */
  registerEmailAccount: `
    MATCH (u:User {userId: $userId})
    MERGE (ea:EmailAccount {accountId: $accountId})
    SET ea.address = $address,
        ea.provider = 'gmail',
        ea.label = $label,
        ea.businessLine = $businessLine
    MERGE (u)-[:OWNS_ACCOUNT]->(ea)
    RETURN ea`,

  /** Get all email accounts for a user */
  getUserAccounts: `
    MATCH (u:User {userId: $userId})-[:OWNS_ACCOUNT]->(ea:EmailAccount)
    RETURN ea.accountId AS id, ea.address AS email, ea.label AS label,
           ea.businessLine AS businessLine
    ORDER BY ea.label ASC`,

  // ─── Email CRUD ─────────────────────────────────────────────────────────────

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

  // ─── User-scoped queries ────────────────────────────────────────────────────

  /** Get urgent/unread emails — scoped to user's accounts */
  getUrgentEmails: `
    MATCH (u:User {userId: $userId})-[:OWNS_ACCOUNT]->(ea:EmailAccount)-[:HAS_EMAIL]->(e:Email)
    WHERE e.urgency IN ['urgent', 'high'] AND e.isRead = false
    RETURN ea.label AS account, ea.accountId AS accountId, e
    ORDER BY e.receivedAt DESC
    LIMIT $limit`,

  /** Get email counts by business line — scoped to user */
  getCountsByBusinessLine: `
    MATCH (u:User {userId: $userId})-[:OWNS_ACCOUNT]->(ea:EmailAccount)-[:HAS_EMAIL]->(e:Email)
    WHERE e.isRead = false
    RETURN e.businessLine AS businessLine, count(e) AS unread
    ORDER BY unread DESC`,

  /** Get emails by account — scoped to user */
  getEmailsByAccount: `
    MATCH (u:User {userId: $userId})-[:OWNS_ACCOUNT]->(ea:EmailAccount {accountId: $accountId})-[:HAS_EMAIL]->(e:Email)
    RETURN e
    ORDER BY e.receivedAt DESC
    LIMIT $limit`,

  /** Get emails that relate to a specific LOB — scoped to user */
  getEmailsByLOB: `
    MATCH (u:User {userId: $userId})-[:OWNS_ACCOUNT]->(ea:EmailAccount)-[:HAS_EMAIL]->(e:Email)-[:RELATES_TO]->(lob:LOB {name: $lobName})
    RETURN ea.label AS account, e
    ORDER BY e.receivedAt DESC
    LIMIT $limit`,

  // ─── Semantic search ────────────────────────────────────────────────────────

  // Project email properties explicitly into a flat map. Returning the bare
  // node `e` makes the driver wrap it as a Node instance (with .properties),
  // which the JS rerank path doesn't unwrap — `c.email.subject` lands as
  // undefined and the rerank doc-builder crashes on the second null-coalesce.
  // Every other RAG query in the codebase already uses field-by-field
  // projection (R365, Toast); doing the same here keeps the shape consistent.

  /** Semantic search — find similar emails by vector */
  semanticSearch: `
    CALL db.index.vector.queryNodes('email_embedding', $topK, $queryVector)
    YIELD node AS e, score
    MATCH (u:User {userId: $userId})-[:OWNS_ACCOUNT]->(ea:EmailAccount)-[:HAS_EMAIL]->(e)
    RETURN ea.label AS account,
           {
             uid:           e.uid,
             subject:       e.subject,
             from:          e.from,
             fromName:      e.fromName,
             receivedAt:    toString(e.receivedAt),
             summary:       e.summary,
             actionNeeded:  e.actionRequired,
             category:      e.category,
             businessLine:  e.businessLine,
             tags:          e.tags,
             isRead:        e.isRead,
             hasAttachments: e.hasAttachments
           } AS email,
           score
    ORDER BY score DESC`,

  /** Semantic search scoped to a specific LOB */
  semanticSearchByLOB: `
    CALL db.index.vector.queryNodes('email_embedding', $topK, $queryVector)
    YIELD node AS e, score
    MATCH (u:User {userId: $userId})-[:OWNS_ACCOUNT]->(ea:EmailAccount)-[:HAS_EMAIL]->(e)
    MATCH (e)-[:RELATES_TO]->(lob:LOB {name: $lobName})
    RETURN ea.label AS account,
           {
             uid:           e.uid,
             subject:       e.subject,
             from:          e.from,
             fromName:      e.fromName,
             receivedAt:    toString(e.receivedAt),
             summary:       e.summary,
             actionNeeded:  e.actionRequired,
             category:      e.category,
             businessLine:  e.businessLine,
             tags:          e.tags,
             isRead:        e.isRead,
             hasAttachments: e.hasAttachments
           } AS email,
           score
    ORDER BY score DESC`,
};
