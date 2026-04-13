// Executive Operations LOB — Neo4j Schema
// Carlos's 7 email accounts, AI triage, WhatsApp escalation

import { write } from '../driver.js';

const EXECUTIVE_SCHEMA = `
MERGE (lob:LOB {name: 'Executive Operations'})
SET lob.description = 'Executive email command center & cross-business coordination',
    lob.phase = 1,
    lob.updatedAt = datetime()
`;

const EXECUTIVE_CONSTRAINTS = [
  `CREATE CONSTRAINT exec_email_account_id IF NOT EXISTS
   FOR (ea:EmailAccount) REQUIRE ea.accountId IS UNIQUE`,

  `CREATE CONSTRAINT exec_email_uid IF NOT EXISTS
   FOR (e:Email) REQUIRE e.uid IS UNIQUE`,

  `CREATE INDEX exec_email_received IF NOT EXISTS
   FOR (e:Email) ON (e.receivedAt)`,

  `CREATE INDEX exec_email_urgency IF NOT EXISTS
   FOR (e:Email) ON (e.urgency)`,
];

const EXECUTIVE_SEED = `
MATCH (lob:LOB {name: 'Executive Operations'})

// ── Email Accounts ──
MERGE (a1:EmailAccount {accountId: 'personal'})
SET a1.address = 'Cdevarona5@gmail.com', a1.provider = 'gmail', a1.label = 'Personal'
MERGE (lob)-[:HAS_EMAIL_ACCOUNT]->(a1)

MERGE (a2:EmailAccount {accountId: 'duo-recovery'})
SET a2.address = 'Carlos@duorecovery.com', a2.provider = 'gmail', a2.label = 'Duo Recovery', a2.businessLine = 'Fitness'
MERGE (lob)-[:HAS_EMAIL_ACCOUNT]->(a2)

MERGE (a3:EmailAccount {accountId: 'rpm-miami'})
SET a3.address = 'Carlos@rpmmiami.com', a3.provider = 'gmail', a3.label = 'RPM Miami', a3.businessLine = 'Property Management'
MERGE (lob)-[:HAS_EMAIL_ACCOUNT]->(a3)

MERGE (a4:EmailAccount {accountId: 'winin-carlos'})
SET a4.address = 'Cdevarona@wininpr.com', a4.provider = 'gmail', a4.label = 'Winin PR / Carlos', a4.businessLine = 'Sportsbook'
MERGE (lob)-[:HAS_EMAIL_ACCOUNT]->(a4)

MERGE (a5:EmailAccount {accountId: 'winin-accounting'})
SET a5.address = 'Accounting@wininpr.com', a5.provider = 'gmail', a5.label = 'Winin PR / Accounting', a5.businessLine = 'Sportsbook'
MERGE (lob)-[:HAS_EMAIL_ACCOUNT]->(a5)

MERGE (a6:EmailAccount {accountId: 'cao-bakery'})
SET a6.address = 'Caorlos@caobakerycafe.com', a6.provider = 'gmail', a6.label = 'Cao Bakery & Café', a6.businessLine = 'Bakery'
MERGE (lob)-[:HAS_EMAIL_ACCOUNT]->(a6)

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
  /** Store a triaged email */
  recordEmail: `
    MATCH (lob:LOB {name: 'Executive Operations'})-[:HAS_EMAIL_ACCOUNT]->(ea:EmailAccount {accountId: $accountId})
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
    MATCH (lob:LOB {name: 'Executive Operations'})
    MATCH (e:Email {uid: $emailUid})
    CREATE (n:Notification {
      channel: $channel,
      sentAt: datetime(),
      escalated: $escalated
    })
    MERGE (e)-[:TRIGGERED]->(n)
    MERGE (lob)-[:HAS_NOTIFICATION]->(n)
    RETURN n`,

  /** Get urgent/unread emails across all accounts */
  getUrgentEmails: `
    MATCH (lob:LOB {name: 'Executive Operations'})-[:HAS_EMAIL_ACCOUNT]->(ea:EmailAccount)-[:HAS_EMAIL]->(e:Email)
    WHERE e.urgency IN ['urgent', 'high'] AND e.isRead = false
    RETURN ea.label AS account, e
    ORDER BY e.receivedAt DESC
    LIMIT $limit`,

  /** Get email counts by business line */
  getCountsByBusinessLine: `
    MATCH (lob:LOB {name: 'Executive Operations'})-[:HAS_EMAIL_ACCOUNT]->(ea:EmailAccount)-[:HAS_EMAIL]->(e:Email)
    WHERE e.isRead = false
    RETURN e.businessLine AS businessLine, count(e) AS unread
    ORDER BY unread DESC`,

  /** Get emails by account */
  getEmailsByAccount: `
    MATCH (ea:EmailAccount {accountId: $accountId})-[:HAS_EMAIL]->(e:Email)
    RETURN e
    ORDER BY e.receivedAt DESC
    LIMIT $limit`,
};
