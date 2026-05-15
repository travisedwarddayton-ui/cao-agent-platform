// MongoDB client — document store for emails, users, accounts
// Neo4j stays as the graph intelligence layer (embeddings, communities, GDS)

import { MongoClient, Db, Collection } from 'mongodb';

let _client: MongoClient | null = null;
let _db: Db | null = null;

export async function getDb(): Promise<Db> {
  if (_db) return _db;

  const uri = process.env.MONGO_URI || 'mongodb://cao:REDACTED_NEO4J_PASSWORD@localhost:27018/cao_platform?authSource=admin';
  _client = new MongoClient(uri);
  await _client.connect();
  _db = _client.db();
  console.log('[mongo] Connected to', _db.databaseName);
  return _db;
}

export async function closeMongo(): Promise<void> {
  if (_client) {
    await _client.close();
    _client = null;
    _db = null;
  }
}

// ─── Collection accessors ────────────────────────────────────────────────────

export async function usersCol(): Promise<Collection<UserDoc>> {
  return (await getDb()).collection('users');
}

export async function accountsCol(): Promise<Collection<EmailAccountDoc>> {
  return (await getDb()).collection('emailAccounts');
}

export async function emailsCol(): Promise<Collection<EmailDoc>> {
  return (await getDb()).collection('emails');
}

export async function oauthTokensCol(): Promise<Collection<OAuthTokenDoc>> {
  return (await getDb()).collection('oauth_tokens');
}

// ─── Document types ──────────────────────────────────────────────────────────

export interface UserDoc {
  _id: string;        // Google userId
  email: string;
  name: string;
  picture?: string;
  lastLoginAt: Date;
  createdAt: Date;
}

export interface EmailAccountDoc {
  _id: string;        // accountId (derived from email)
  userId: string;
  address: string;
  provider: string;   // 'gmail' | 'outlook'
  label: string;
  businessLine: string;
  createdAt: Date;

  // Token health — surfaced via /api/email/accounts so the dashboard can show
  // a "reconnect" badge instead of silently failing fetches.
  needsReauth?: boolean;
  lastRefreshAt?: Date;       // last successful fetch (= proves the token still works)
  lastRefreshError?: string;  // human-readable last failure
  lastRefreshErrorAt?: Date;
}

export interface OAuthTokenDoc {
  _id: string;             // `${userId}:${accountId}`
  userId: string;
  accountId: string;
  provider: 'gmail' | 'outlook';

  access_token: string;
  refresh_token: string;
  token_type: string;

  // Google's googleapis client uses `expiry_date` (epoch ms).
  // Microsoft Identity Platform returns `expires_in` (seconds) which we convert to
  // `expires_at` (epoch ms) at save time. Both fields are kept in their native
  // shape so the per-provider modules can hand the doc back without translation.
  expiry_date?: number;
  expires_at?: number;

  email?: string;
  display_name?: string;

  updatedAt: Date;
}

export interface EmailDoc {
  _id: string;        // uid (Gmail message ID)
  accountId: string;
  userId: string;
  from: string;
  fromName: string;
  to: string;
  subject: string;
  snippet: string;
  receivedAt: Date;
  isRead: boolean;
  hasAttachments: boolean;
  attachmentNames: string[];
  attachmentTexts: string[];

  // Triage
  priority: string;
  category: string;
  businessLine: string;
  summary: string;
  actionNeeded: string;
  suggestedReply?: string;
  tags: string[];
  notifyWhatsApp: boolean;

  // Graph references (written back after GDS runs)
  communityId?: number;
  topicLabel?: string;
  topicDescription?: string;

  // Embedding stored in MongoDB for backup; Neo4j holds the indexed copy
  embedding?: number[];

  // Set when the user replies via the platform — drives auto-disappear from
  // the inbox view. Email stays in Gmail/Outlook untouched; this is dashboard-side state.
  repliedAt?: Date;
  repliedBy?: string;

  // Set when the user closes the email dialog without replying — triages the
  // email out of the dashboard view (the user has seen it and chosen not to
  // act). Same dashboard-only contract as repliedAt; never touches the source
  // mailbox.
  dismissedAt?: Date;
  dismissedBy?: string;

  updatedAt: Date;
}

// ─── Index setup (idempotent) ────────────────────────────────────────────────

export async function ensureIndexes(): Promise<void> {
  const db = await getDb();

  // ── emails ──
  const emails = db.collection<EmailDoc>('emails');
  await emails.createIndex({ accountId: 1, receivedAt: -1 });
  await emails.createIndex({ userId: 1, receivedAt: -1 });
  await emails.createIndex({ userId: 1, priority: 1 });
  await emails.createIndex({ userId: 1, communityId: 1 });
  await emails.createIndex(
    { subject: 'text', from: 'text', fromName: 'text', summary: 'text' },
    { name: 'email_text_search' },
  );

  // ── emailAccounts ──
  const accounts = db.collection<EmailAccountDoc>('emailAccounts');
  await accounts.createIndex({ userId: 1, label: 1 }); // covers sorted find({ userId })

  // ── oauth_tokens ──
  // _id is `${userId}:${accountId}` so primary lookups are O(1) without an index.
  // userId index supports any future "list every token for this user" sweep
  // (e.g. the refresher already queries emailAccounts, but a token-first sweep
  //  would land here).
  const oauthTokens = db.collection<OAuthTokenDoc>('oauth_tokens');
  await oauthTokens.createIndex({ userId: 1 });

  // ── r365_daily_sales ──
  const r365Sales = db.collection('r365_daily_sales');
  await r365Sales.createIndex({ reportDate: 1 }, { unique: true });
  await r365Sales.createIndex({ savedAt: -1 });

  // ── r365_rows ──
  const r365Rows = db.collection('r365_rows');
  await r365Rows.createIndex({ location: 1, date: 1 }, { unique: true }); // upsert filter + aggregation
  await r365Rows.createIndex({ date: 1 });                                 // range queries and sorts

  // ── agent_snapshots (materialized view cache) ──
  const snapshots = db.collection('agent_snapshots');
  await snapshots.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }); // MongoDB TTL auto-delete

  // ── winin_customers ── single source of truth for the Winin pipeline.
  // (The legacy `winin_deposits` collection was empty in production on
  // 2026-05-13 and dropped as part of the customer-centric refactor.)
  // One doc per phone; deposits live INSIDE the doc as `transactions[]`.
  // See src/winin/customer-store.ts for the schema.
  const wininCustomers = db.collection('winin_customers');
  await wininCustomers.createIndex({ 'identity.phone': 1 }, { unique: true });   // customer lookup (matches _id)
  await wininCustomers.createIndex({ 'transactions._id': 1 });                    // find customer by transaction id
  await wininCustomers.createIndex({ 'transactions.status': 1, updatedAt: -1 });  // queue lists across all customers
  await wininCustomers.createIndex({ updatedAt: -1 });                            // recent-activity sort
  await wininCustomers.createIndex({ 'compliance.verdict': 1 });                  // block-list queries
  await wininCustomers.createIndex({ 'flags.code': 1, 'flags.clearedAt': 1 });    // open-flag scans

  // ── compliance_items ──
  const complianceItems = db.collection('compliance_items');
  await complianceItems.createIndex({ publishedAt: -1 });                     // tile listing
  await complianceItems.createIndex({ firstSeenAt: -1 });                     // "new since last visit"
  await complianceItems.createIndex({ sourceId: 1, publishedAt: -1 });        // per-source views
  await complianceItems.createIndex({ severity: 1, publishedAt: -1 });        // severity filter
  await complianceItems.createIndex({ jurisdiction: 1, publishedAt: -1 });    // jurisdiction filter
  await complianceItems.createIndex({ 'deadlines.dueDate': 1 });              // upcoming deadline scans
  await complianceItems.createIndex({ actionableForWinin: 1, publishedAt: -1 });

  // ── compliance_fetches ──
  const complianceFetches = db.collection('compliance_fetches');
  await complianceFetches.createIndex({ sourceId: 1, startedAt: -1 });

  // ── compliance_digests ──
  const complianceDigests = db.collection('compliance_digests');
  await complianceDigests.createIndex({ generatedAt: -1 });

  // ── per-bakery collections (15 each: labor, cash, employees, jobs, scheduled shifts, info, r365) ──
  const { ensureLaborIndexes }            = await import('../bakery/labor_store.js');
  const { ensureCashIndexes }             = await import('../bakery/cash_store.js');
  const { ensureEmployeesIndexes }        = await import('../bakery/employees_store.js');
  const { ensureJobsIndexes }             = await import('../bakery/jobs_store.js');
  const { ensureScheduledShiftsIndexes }  = await import('../bakery/scheduled_shifts_store.js');
  const { ensureInfoIndexes }             = await import('../bakery/info_store.js');
  const { ensureR365Indexes, migrateFromGlobalR365 } = await import('../bakery/r365_store.js');
  await ensureLaborIndexes();
  await ensureCashIndexes();
  await ensureEmployeesIndexes();
  await ensureJobsIndexes();
  await ensureScheduledShiftsIndexes();
  await ensureInfoIndexes();
  await ensureR365Indexes();
  // One-shot migration of legacy `r365_rows` → per-bakery `bakery_<slug>_r365`.
  // Idempotent — checks if per-bakery is already populated; no-op on re-runs.
  await migrateFromGlobalR365();

  // ── DSS approval audit log (cross-cutting, single global collection) ──
  const { ensureDSSApprovalsIndexes } = await import('../reconciliation/audit_store.js');
  await ensureDSSApprovalsIndexes();

  // ── DSS preview bundles (vision-approve preview ↔ commit handoff) ──
  const { ensurePreviewBundlesIndexes } = await import('../reconciliation/preview_store.js');
  await ensurePreviewBundlesIndexes();

  // ── Winin deposit audit log + per-customer lock (sportsbook side) ──
  const { ensureWininDepositIndexes, ensureWininLockIndexes } = await import('../winin/audit_store.js');
  await ensureWininDepositIndexes();
  await ensureWininLockIndexes();

  // ── Uber reconciliation audit log + store-mapping + ledger ──
  const { ensureUberReconIndexes } = await import('../reconciliation/uber-audit-store.js');
  const { ensureStoreMappingIndexes } = await import('../reconciliation/uber-store-mapping.js');
  const { ensureUberLedgerIndexes } = await import('../reconciliation/uber-ledger.js');
  const { ensureExtensionTokenIndexes } = await import('../auth/extension-token.js');
  const { ensureCsvIngestAuditIndexes } = await import('../reconciliation/uber-csv-ingest-audit.js');
  await ensureUberReconIndexes();
  await ensureStoreMappingIndexes();
  await ensureUberLedgerIndexes();
  await ensureExtensionTokenIndexes();
  await ensureCsvIngestAuditIndexes();

  console.log('[mongo] Indexes ensured');
}

// ─── Persistent snapshot cache (materialized views) ──────────────────────────
// Survives server restarts / Cloud Run cold starts. Backed by agent_snapshots
// collection with a TTL index — MongoDB auto-deletes expired entries.

const SNAPSHOTS = 'agent_snapshots';

/** Read a non-expired snapshot from MongoDB. Returns null on miss or expiry. */
export async function snapshotGet(key: string): Promise<any | null> {
  const db = await getDb();
  const doc = await db.collection(SNAPSHOTS).findOne(
    { _id: key, expiresAt: { $gt: new Date() } } as any,
  );
  return doc ? (doc as any).data : null;
}

/** Write a snapshot to MongoDB. Overwrites any existing entry for the same key. */
export async function snapshotSet(key: string, data: any, ttlMs: number): Promise<void> {
  const db = await getDb();
  await db.collection(SNAPSHOTS).updateOne(
    { _id: key } as any,
    { $set: { data, computedAt: new Date(), expiresAt: new Date(Date.now() + ttlMs), ttlMs } },
    { upsert: true },
  );
}

/**
 * Load all non-expired snapshots so the in-memory cache can be pre-warmed on
 * server startup without re-running any expensive queries.
 */
export async function snapshotWarmAll(): Promise<Array<{ key: string; data: any; ttlMs: number; computedAt: Date }>> {
  const db = await getDb();
  const docs = await db.collection(SNAPSHOTS)
    .find({ expiresAt: { $gt: new Date() } })
    .toArray();
  return docs.map(d => ({
    key:         d._id as unknown as string,
    data:        (d as any).data,
    ttlMs:       (d as any).ttlMs as number,
    computedAt:  (d as any).computedAt as Date,
  }));
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Upsert a user on login */
export async function upsertUser(user: Omit<UserDoc, 'createdAt' | 'lastLoginAt'> & { _id: string }): Promise<void> {
  const col = await usersCol();
  await col.updateOne(
    { _id: user._id },
    {
      $set: { email: user.email, name: user.name, picture: user.picture, lastLoginAt: new Date() },
      $setOnInsert: { createdAt: new Date() },
    },
    { upsert: true },
  );
}

/** Upsert an email account */
export async function upsertEmailAccount(account: Omit<EmailAccountDoc, 'createdAt'>): Promise<void> {
  const col = await accountsCol();
  await col.updateOne(
    { _id: account._id },
    {
      $set: { userId: account.userId, address: account.address, provider: account.provider, label: account.label, businessLine: account.businessLine },
      $setOnInsert: { createdAt: new Date() },
    },
    { upsert: true },
  );
}

/** Get all email accounts for a user */
export async function getUserAccountsMongo(userId: string): Promise<EmailAccountDoc[]> {
  const col = await accountsCol();
  return col.find({ userId }).sort({ label: 1 }).toArray();
}

/** Mark an account as healthy after a successful fetch / refresh. */
export async function markAccountHealthy(accountId: string): Promise<void> {
  const col = await accountsCol();
  await col.updateOne(
    { _id: accountId },
    {
      $set: { needsReauth: false, lastRefreshAt: new Date() },
      $unset: { lastRefreshError: '', lastRefreshErrorAt: '' },
    },
  );
}

/** Mark an account as needing re-auth. Records the error message for the UI. */
export async function markAccountNeedsReauth(accountId: string, error: string): Promise<void> {
  const col = await accountsCol();
  await col.updateOne(
    { _id: accountId },
    { $set: { needsReauth: true, lastRefreshError: error.slice(0, 500), lastRefreshErrorAt: new Date() } },
  );
}

/** Mark a single email as replied — auto-hides it from the inbox view. The
 *  email itself stays untouched in Gmail/Outlook. Idempotent. Upserts so it
 *  works even if the email hasn't been persisted to Mongo yet (e.g. the user
 *  replied to it directly from the cache without a fresh fetch). */
export async function markEmailReplied(uid: string, userId: string): Promise<void> {
  const col = await emailsCol();
  await col.updateOne(
    { _id: uid },
    {
      $set: { repliedAt: new Date(), repliedBy: userId, updatedAt: new Date() },
      $setOnInsert: { _id: uid, userId },
    },
    { upsert: true },
  );
}

/** Given a list of UIDs, return the subset the user has already replied to. */
export async function findRepliedUids(uids: string[], userId: string): Promise<Set<string>> {
  if (uids.length === 0) return new Set();
  const col = await emailsCol();
  const docs = await col.find(
    { _id: { $in: uids }, userId, repliedAt: { $exists: true } },
    { projection: { _id: 1 } },
  ).toArray();
  return new Set(docs.map(d => d._id));
}

/** Mark a single email as dismissed — auto-hides it from the inbox view
 *  exactly like markEmailReplied, but used when the user closes the dialog
 *  without replying. Idempotent. Same upsert shape so it works on emails not
 *  yet persisted to Mongo. */
export async function markEmailDismissed(uid: string, userId: string): Promise<void> {
  const col = await emailsCol();
  await col.updateOne(
    { _id: uid },
    {
      $set: { dismissedAt: new Date(), dismissedBy: userId, updatedAt: new Date() },
      $setOnInsert: { _id: uid, userId },
    },
    { upsert: true },
  );
}

/** Given a list of UIDs, return the subset the user has dismissed. */
export async function findDismissedUids(uids: string[], userId: string): Promise<Set<string>> {
  if (uids.length === 0) return new Set();
  const col = await emailsCol();
  const docs = await col.find(
    { _id: { $in: uids }, userId, dismissedAt: { $exists: true } },
    { projection: { _id: 1 } },
  ).toArray();
  return new Set(docs.map(d => d._id));
}

/** Count emails this user has already handled (replied or dismissed) for a
 *  given account. Used to inflate the per-account fetch window so the inbox
 *  view refills naturally as the user triages — without it, the list shrinks
 *  monotonically until the cache TTL expires and even then only the same
 *  most-recent N reappear. */
export async function countHandledByAccount(userId: string, accountId: string): Promise<number> {
  const col = await emailsCol();
  return col.countDocuments({
    userId,
    accountId,
    $or: [{ repliedAt: { $exists: true } }, { dismissedAt: { $exists: true } }],
  });
}

/** Undo dismissals from the last N hours for a given user. Used by the
 *  /api/admin/undismiss-recent recovery endpoint after the close-on-dismiss
 *  rollout caught users by surprise. Only flips a flag — never moves or
 *  deletes anything in the source mailbox. */
export async function undismissRecent(userId: string, hoursBack: number): Promise<number> {
  const col = await emailsCol();
  const cutoff = new Date(Date.now() - hoursBack * 3600 * 1000);
  const result = await col.updateMany(
    { userId, dismissedBy: userId, dismissedAt: { $gte: cutoff } },
    { $unset: { dismissedAt: '', dismissedBy: '' }, $currentDate: { updatedAt: true } },
  );
  return result.modifiedCount;
}

/** Upsert a batch of triaged emails */
export async function upsertEmails(emails: EmailDoc[]): Promise<number> {
  if (emails.length === 0) return 0;
  const col = await emailsCol();
  const ops = emails.map(e => ({
    updateOne: {
      filter: { _id: e._id },
      update: { $set: { ...e, updatedAt: new Date() } },
      upsert: true,
    },
  }));
  const result = await col.bulkWrite(ops);
  return result.upsertedCount + result.modifiedCount;
}

/** Get emails for a user by priority */
export async function getUserEmails(userId: string, opts?: { limit?: number; priority?: string }): Promise<EmailDoc[]> {
  const col = await emailsCol();
  const filter: Record<string, any> = { userId };
  if (opts?.priority) filter.priority = opts.priority;
  return col.find(filter).sort({ receivedAt: -1 }).limit(opts?.limit || 100).toArray();
}

/** Full-text search emails */
export async function searchEmailsMongo(userId: string, query: string, limit = 20): Promise<EmailDoc[]> {
  const col = await emailsCol();
  return col.find(
    { userId, $text: { $search: query } },
    { score: { $meta: 'textScore' } } as any,
  ).sort({ score: { $meta: 'textScore' } } as any).limit(limit).toArray();
}

/** Get emails by community ID */
export async function getEmailsByCommunity(userId: string, communityId: number): Promise<EmailDoc[]> {
  const col = await emailsCol();
  return col.find({ userId, communityId }).sort({ receivedAt: -1 }).toArray();
}

// ─── OAuth token storage ─────────────────────────────────────────────────────
// Backs both Gmail (`src/email/oauth.ts`) and Outlook (`src/email/outlook-oauth.ts`).
// Lives in MongoDB rather than the container filesystem so refresh tokens
// survive Cloud Run instance churn — the previous on-disk scheme caused users
// to be kicked back to "reauth required" within minutes whenever the
// load-balancer routed them to a fresh instance.

function oauthTokenId(userId: string, accountId: string): string {
  return `${userId}:${accountId}`;
}

export async function loadOAuthTokenDoc(userId: string, accountId: string): Promise<OAuthTokenDoc | null> {
  const col = await oauthTokensCol();
  return col.findOne({ _id: oauthTokenId(userId, accountId) });
}

export async function saveOAuthTokenDoc(
  userId: string,
  accountId: string,
  provider: 'gmail' | 'outlook',
  fields: Partial<OAuthTokenDoc>,
): Promise<void> {
  const col = await oauthTokensCol();
  await col.updateOne(
    { _id: oauthTokenId(userId, accountId) },
    {
      $set: { ...fields, userId, accountId, provider, updatedAt: new Date() },
    },
    { upsert: true },
  );
}

export async function hasOAuthTokenDoc(userId: string, accountId: string): Promise<boolean> {
  const col = await oauthTokensCol();
  const found = await col.findOne(
    { _id: oauthTokenId(userId, accountId) },
    { projection: { _id: 1 } },
  );
  return found !== null;
}

export async function deleteOAuthTokenDoc(userId: string, accountId: string): Promise<void> {
  const col = await oauthTokensCol();
  await col.deleteOne({ _id: oauthTokenId(userId, accountId) });
}

/** Write community results back to email docs */
export async function setCommunityOnEmails(updates: Array<{ uid: string; communityId: number; topicLabel: string; topicDescription: string }>): Promise<void> {
  if (updates.length === 0) return;
  const col = await emailsCol();
  const ops = updates.map(u => ({
    updateOne: {
      filter: { _id: u.uid },
      update: { $set: { communityId: u.communityId, topicLabel: u.topicLabel, topicDescription: u.topicDescription } },
    },
  }));
  await col.bulkWrite(ops);
}
