// Unified inbox — orchestrates Gmail + Outlook fetch + AI triage across a user's accounts
// Emails are stored in MongoDB (document store). Lightweight reference nodes
// with embeddings are written to Neo4j for GDS community detection + vector search.

import type { EmailAccount } from './accounts.js';
import { fetchGmailMessages } from './gmail.js';
import type { GmailMessage } from './gmail.js';
import { fetchOutlookMessages } from './outlook.js';
import { hasToken } from './oauth.js';
import { hasOutlookToken } from './outlook-oauth.js';
import { triageEmails } from './triage.js';
import type { TriagedEmail, InboxSummary } from './types.js';
import { write, query } from '../graph/driver.js';
import { EMAIL_QUERIES } from '../graph/schemas/email.js';
import { embedEmailsBatch } from '../graph/embeddings.js';
import { getUserAccountsMongo, upsertEmails, markAccountHealthy, markAccountNeedsReauth, findRepliedUids, findDismissedUids, countHandledByAccount } from '../db/mongo.js';
import type { EmailDoc } from '../db/mongo.js';

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_EMAILS_PER_ACCOUNT = 50; // default visible target per account post-filter
const MAX_PER_ACCOUNT_FETCH = 250;     // upper bound on inflated fetch — keeps Gmail/Graph cost + triage cost bounded even if a user has handled hundreds

interface CacheEntry {
  summary: InboxSummary;
  fetchedAt: number;
}

// Per-user cache
const cacheMap: Map<string, CacheEntry> = new Map();

/**
 * Get a user's registered email accounts from MongoDB.
 */
export async function getUserAccounts(userId: string): Promise<EmailAccount[]> {
  const docs = await getUserAccountsMongo(userId);
  return docs.map(d => ({
    id: d._id,
    email: d.address,
    label: d.label,
    businessLine: d.businessLine || 'General',
    active: true,
    provider: d.provider,
    needsReauth: d.needsReauth || false,
    lastRefreshAt: d.lastRefreshAt,
    lastRefreshError: d.lastRefreshError,
    lastRefreshErrorAt: d.lastRefreshErrorAt,
  }));
}

// Adapter: GmailMessage → RawEmail shape expected by triage
function toRawEmail(msg: GmailMessage) {
  return {
    uid: msg.uid,
    accountId: msg.accountId,
    from: msg.from,
    fromName: msg.fromName,
    to: msg.to,
    subject: msg.subject,
    body: msg.body,
    snippet: msg.snippet,
    receivedAt: msg.receivedAt,
    isRead: msg.isRead,
    hasAttachments: msg.hasAttachments,
    attachmentNames: msg.attachmentNames,
    attachmentTexts: msg.attachmentTexts,
  };
}

/**
 * Progress event emitted by `getInbox()` when an `onProgress` callback is supplied.
 * Carries enough detail for a streaming UI to show "fetching from X" /
 * "analyzing priority" type messages without lying about what's actually happening.
 */
export interface InboxProgressEvent {
  stage:
    | 'loading-accounts'
    | 'checking-tokens'
    | 'fetching'
    | 'analyzing'
    | 'indexing'
    | 'cached'
    | 'done';
  label: string;
  // Optional per-account context for the fetch/analyze/indexing phases.
  accountLabel?: string;
  // Soft progress hint (0..1) — used for an optional progress bar; not exact.
  fraction?: number;
}

export type InboxProgressFn = (event: InboxProgressEvent) => void;

/**
 * Get the unified inbox for a user. Uses cache unless force=true or cache is stale.
 *
 * Pass `onProgress` to receive stage-level progress events — used by the
 * `/api/email/inbox/stream` SSE endpoint so the dashboard can show live
 * "fetching from X / analyzing priority" status instead of a bare spinner.
 */
export async function getInbox(
  userId: string,
  userName: string,
  opts: {
    force?: boolean;
    onlyUnread?: boolean;
    limit?: number;
    onProgress?: InboxProgressFn;
  } = {},
): Promise<InboxSummary> {
  const now = Date.now();
  const cached = cacheMap.get(userId);
  const emit = opts.onProgress || (() => {});

  if (!opts.force && cached && now - cached.fetchedAt < CACHE_TTL_MS) {
    emit({ stage: 'cached', label: 'Using cached inbox', fraction: 1 });
    return cached.summary;
  }

  emit({ stage: 'loading-accounts', label: 'Loading your accounts…', fraction: 0.05 });

  // Load user's accounts from MongoDB
  const accounts = await getUserAccounts(userId);

  if (accounts.length === 0) {
    console.warn(`[inbox] No accounts registered for user ${userId}`);
  }

  emit({ stage: 'checking-tokens', label: 'Checking inbox connections…', fraction: 0.1 });

  // Filter to accounts that have OAuth tokens (Gmail or Outlook)
  // Accounts with no token are added to reauthRequired immediately
  const reauthRequired: InboxSummary['reauthRequired'] = [];

  const authorizedAccounts: typeof accounts = [];
  for (const a of accounts) {
    const isOutlook = a.provider === 'outlook';
    const authorized = isOutlook ? await hasOutlookToken(userId, a.id) : await hasToken(userId, a.id);
    if (!authorized) {
      console.log(`[inbox] Skipping ${a.label} — no OAuth token`);
      reauthRequired.push({ accountId: a.id, label: a.label, provider: a.provider || 'gmail' });
      continue;
    }
    authorizedAccounts.push(a);
  }

  const allEmails: TriagedEmail[] = [];
  const byAccount: InboxSummary['byAccount'] = {};
  const accountMap: Record<string, EmailAccount> = Object.fromEntries(
    accounts.map(a => [a.id, a]),
  );

  // Fetch from authorized accounts — 3 at a time to avoid rate limits
  const CONCURRENCY = 3;
  const perAccountLimit = opts.limit || DEFAULT_EMAILS_PER_ACCOUNT;
  const totalBatches = Math.max(1, Math.ceil(authorizedAccounts.length / CONCURRENCY));

  // Per-account handled count (replied + dismissed) so we can over-fetch by
  // exactly that many. Without this, every dismiss permanently shrinks the
  // visible list until cache TTL expires — and even then the same recent N
  // are returned, so older messages never come into view.
  const handledByAccount: Record<string, number> = {};
  await Promise.all(
    authorizedAccounts.map(async a => {
      handledByAccount[a.id] = await countHandledByAccount(userId, a.id).catch(() => 0);
    }),
  );

  for (let i = 0; i < authorizedAccounts.length; i += CONCURRENCY) {
    const chunk = authorizedAccounts.slice(i, i + CONCURRENCY);
    const batchIdx = Math.floor(i / CONCURRENCY);
    // Each batch occupies ~80% of the bar (10% to 90%); the leading 10% covered
    // accounts/tokens, the trailing 10% covers the final sort + cache write.
    const batchStart = 0.1 + (batchIdx / totalBatches) * 0.8;
    const batchEnd = 0.1 + ((batchIdx + 1) / totalBatches) * 0.8;
    const chunkLabel = chunk.map(a => a.label).join(', ');

    emit({
      stage: 'fetching',
      label: chunk.length === 1 ? `Fetching emails from ${chunkLabel}…` : `Fetching emails from ${chunkLabel}…`,
      accountLabel: chunkLabel,
      fraction: batchStart,
    });

    const results = await Promise.allSettled(
      chunk.map(account => {
        const inflatedLimit = Math.min(
          MAX_PER_ACCOUNT_FETCH,
          perAccountLimit + (handledByAccount[account.id] || 0),
        );
        const fetcher = account.provider === 'outlook'
          ? fetchOutlookMessages(userId, account, inflatedLimit, opts.onlyUnread || false)
          : fetchGmailMessages(userId, account, inflatedLimit, opts.onlyUnread || false);
        return fetcher
          .then(msgs => ({ account, msgs, authError: false, errMsg: '' }))
          .catch(err => {
            const errMsg: string = err?.message || String(err);
            const authError = /invalid_grant|invalid_credentials|401|403|unauthorized|token.*expired|refresh.*failed|insufficient.*scope|insufficient authentication/i.test(errMsg);
            console.error(`[inbox] Failed to fetch ${account.id} (authError=${authError}):`, errMsg);
            return { account, msgs: [] as GmailMessage[], authError, errMsg };
          });
      }),
    );

    for (const result of results) {
      if (result.status === 'fulfilled') {
        const { account, msgs, authError, errMsg } = result.value;

        if (authError) {
          reauthRequired.push({ accountId: account.id, label: account.label, provider: account.provider || 'gmail' });
          // Persist auth-failure state so /api/email/accounts can surface it.
          markAccountNeedsReauth(account.id, errMsg).catch(() => {});
        } else {
          // Successful fetch proves the token is still valid (refreshed or fresh).
          markAccountHealthy(account.id).catch(() => {});
        }

        // Hide already-replied or dismissed emails from the dashboard view
        // (Mongo-backed dashboard state; the underlying Gmail/Outlook message
        // is untouched). Counts in byAccount also exclude both so the badge
        // doesn't lie.
        const uidsToCheck = msgs.map(m => m.uid);
        const [repliedSet, dismissedSet] = await Promise.all([
          findRepliedUids(uidsToCheck, userId),
          findDismissedUids(uidsToCheck, userId),
        ]);
        const handledCount = repliedSet.size + dismissedSet.size;
        const fresh = handledCount > 0
          ? msgs.filter(m => !repliedSet.has(m.uid) && !dismissedSet.has(m.uid))
          : msgs;
        if (handledCount > 0) {
          console.log(`[inbox] ${account.id}: hid ${repliedSet.size} replied + ${dismissedSet.size} dismissed email(s) from view`);
        }

        byAccount[account.id] = {
          label: account.label,
          unread: fresh.filter(m => !m.isRead).length,
          total: fresh.length,
        };

        if (fresh.length > 0) {
          try {
            emit({
              stage: 'analyzing',
              label: `Analyzing priority and actions for ${account.label}…`,
              accountLabel: account.label,
              fraction: batchStart + (batchEnd - batchStart) * 0.4,
            });
            const rawEmails = fresh.map(toRawEmail);
            const triaged = await triageEmails(rawEmails, accountMap, userName);
            allEmails.push(...triaged);

            emit({
              stage: 'indexing',
              label: `Indexing ${account.label} for search…`,
              accountLabel: account.label,
              fraction: batchStart + (batchEnd - batchStart) * 0.8,
            });
            // Persist: MongoDB (full docs) + Neo4j (lightweight refs) + embeddings
            await persistEmails(userId, triaged);
          } catch (err: any) {
            console.error(`[inbox] Triage failed for ${account.id}:`, err.message);
          }
        }
      }
    }
  }

  // Sort newest first
  allEmails.sort((a, b) => b.receivedAt.getTime() - a.receivedAt.getTime());

  const summary: InboxSummary = {
    fetchedAt: new Date(),
    totalUnread: allEmails.filter(e => !e.isRead).length,
    byAccount,
    urgent: allEmails.filter(e => e.priority === 'urgent'),
    high: allEmails.filter(e => e.priority === 'high'),
    normal: allEmails.filter(e => e.priority === 'normal'),
    low: allEmails.filter(e => e.priority === 'low'),
    junk: allEmails.filter(e => e.priority === 'junk'),
    reauthRequired,
  };

  cacheMap.set(userId, { summary, fetchedAt: now });
  emit({ stage: 'done', label: 'Done', fraction: 1 });
  return summary;
}

/**
 * Get emails for a specific account (must belong to user).
 */
export async function getAccountEmails(
  userId: string,
  userName: string,
  accountId: string,
): Promise<TriagedEmail[]> {
  const accounts = await getUserAccounts(userId);
  const account = accounts.find(a => a.id === accountId);
  if (!account) {
    throw new Error(`Account ${accountId} not found for this user`);
  }

  const accountMap: Record<string, EmailAccount> = Object.fromEntries(
    accounts.map(a => [a.id, a]),
  );

  const msgs = await fetchGmailMessages(userId, account, DEFAULT_EMAILS_PER_ACCOUNT, false);
  if (msgs.length === 0) return [];

  return triageEmails(msgs.map(toRawEmail), accountMap, userName);
}

/**
 * Search across cached inbox for a user.
 */
export function searchInbox(userId: string, searchQuery: string): TriagedEmail[] {
  const cached = cacheMap.get(userId);
  if (!cached) return [];

  const all = [
    ...cached.summary.urgent,
    ...cached.summary.high,
    ...cached.summary.normal,
    ...cached.summary.low,
  ];

  const q = searchQuery.toLowerCase();
  return all.filter(e =>
    e.subject.toLowerCase().includes(q) ||
    e.from.toLowerCase().includes(q) ||
    e.fromName.toLowerCase().includes(q) ||
    e.summary.toLowerCase().includes(q) ||
    e.tags.some(t => t.includes(q)) ||
    e.businessLine.toLowerCase().includes(q) ||
    e.accountLabel.toLowerCase().includes(q),
  );
}

/**
 * Invalidate cache for a user, or all caches.
 */
export function invalidateCache(userId?: string): void {
  if (userId) {
    cacheMap.delete(userId);
  } else {
    cacheMap.clear();
  }
}

// ─── Persistence: MongoDB (documents) + Neo4j (graph refs) + Voyage AI ──────

/**
 * Store triaged emails in MongoDB and sync lightweight refs to Neo4j.
 * MongoDB is the source of truth; Neo4j holds only what GDS/vector search needs.
 */
async function persistEmails(userId: string, emails: TriagedEmail[]): Promise<void> {
  // 1. Upsert full email documents into MongoDB
  const docs: EmailDoc[] = emails.map(e => ({
    _id: e.uid,
    accountId: e.accountId,
    userId,
    from: e.from,
    fromName: e.fromName,
    to: e.to,
    subject: e.subject,
    snippet: e.snippet,
    receivedAt: e.receivedAt,
    isRead: e.isRead,
    hasAttachments: e.hasAttachments,
    attachmentNames: e.attachmentNames,
    attachmentTexts: e.attachmentTexts,
    priority: e.priority,
    category: e.category,
    businessLine: e.businessLine,
    summary: e.summary,
    actionNeeded: e.actionNeeded,
    suggestedReply: e.suggestedReply,
    tags: e.tags,
    notifyWhatsApp: e.notifyWhatsApp,
    updatedAt: new Date(),
  }));

  try {
    const count = await upsertEmails(docs);
    console.log(`[inbox] MongoDB: upserted ${count} emails`);
  } catch (err: any) {
    console.error(`[inbox] MongoDB persist failed:`, err.message);
  }

  // 2. Check which emails already exist in Neo4j to avoid duplicate graph writes
  const existingUids = new Set<string>();
  try {
    const existing = await query<{ uid: string }>(
      `UNWIND $uids AS uid
       MATCH (e:Email {uid: uid})
       RETURN e.uid AS uid`,
      { uids: emails.map(e => e.uid) },
    );
    for (const r of existing) existingUids.add(r.uid);
  } catch { /* proceed */ }

  const newEmails = emails.filter(e => !existingUids.has(e.uid));
  if (newEmails.length === 0) {
    console.log(`[inbox] Neo4j: all ${emails.length} refs already exist`);
    return;
  }
  console.log(`[inbox] Neo4j: writing ${newEmails.length} new refs (${existingUids.size} exist)`);

  // 3. Write lightweight Neo4j reference nodes (for GDS + vector search)
  for (const e of newEmails) {
    try {
      await write(EMAIL_QUERIES.recordEmail, {
        accountId: e.accountId,
        uid: e.uid,
        subject: e.subject,
        from: e.from,
        fromName: e.fromName,
        receivedAt: e.receivedAt.toISOString(),
        urgency: e.priority,
        category: e.category,
        businessLine: e.businessLine,
        actionRequired: e.actionNeeded,
        summary: e.summary,
        isRead: e.isRead,
      });

      const lobName = mapBusinessLineToLOB(e.businessLine);
      if (lobName) {
        await write(EMAIL_QUERIES.linkToLOB, { uid: e.uid, lobName });
      }
    } catch (err: any) {
      console.error(`[inbox] Neo4j ref write failed for ${e.uid}:`, err.message);
    }
  }

  // 4. Generate and store Voyage AI embeddings (on Neo4j nodes for vector index)
  try {
    await embedEmailsBatch(newEmails.map(e => ({
      uid: e.uid,
      subject: e.subject,
      from: e.from,
      fromName: e.fromName,
      summary: e.summary,
      category: e.category,
      businessLine: e.businessLine,
      actionRequired: e.actionNeeded,
      tags: e.tags,
      attachmentTexts: e.attachmentTexts,
    })));
  } catch (err: any) {
    console.error(`[inbox] Embedding generation failed:`, err.message);
  }
}

/** Map a business line string to an LOB name, if one exists */
function mapBusinessLineToLOB(businessLine: string): string | null {
  const bl = businessLine.toLowerCase();
  if (bl.includes('bakery')) return 'Bakery';
  if (bl.includes('sportsbook')) return 'Sportsbook';
  if (bl.includes('property')) return 'Property Management';
  if (bl.includes('fitness') || bl.includes('gym') || bl.includes('wellness')) return 'Fitness Studios';
  return null;
}
