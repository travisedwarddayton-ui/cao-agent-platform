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
  provider: string;   // 'gmail'
  label: string;
  businessLine: string;
  createdAt: Date;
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

  updatedAt: Date;
}

// ─── Index setup (idempotent) ────────────────────────────────────────────────

export async function ensureIndexes(): Promise<void> {
  const db = await getDb();

  const emails = db.collection<EmailDoc>('emails');
  await emails.createIndex({ accountId: 1, receivedAt: -1 });
  await emails.createIndex({ userId: 1, receivedAt: -1 });
  await emails.createIndex({ userId: 1, priority: 1 });
  await emails.createIndex({ userId: 1, communityId: 1 });
  await emails.createIndex(
    { subject: 'text', from: 'text', fromName: 'text', summary: 'text' },
    { name: 'email_text_search' },
  );

  const accounts = db.collection<EmailAccountDoc>('emailAccounts');
  await accounts.createIndex({ userId: 1 });

  console.log('[mongo] Indexes ensured');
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
