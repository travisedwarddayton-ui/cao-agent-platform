// Unified inbox — orchestrates Gmail API fetch + AI triage across a user's accounts
// Accounts are loaded dynamically from Neo4j, not hardcoded.
// Caches results per user with a TTL, supports force-refresh.

import type { EmailAccount } from './accounts.js';
import { fetchGmailMessages } from './gmail.js';
import type { GmailMessage } from './gmail.js';
import { hasToken } from './oauth.js';
import { triageEmails } from './triage.js';
import type { TriagedEmail, InboxSummary } from './types.js';
import { query } from '../graph/driver.js';
import { EMAIL_QUERIES } from '../graph/schemas/email.js';

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_EMAILS_PER_ACCOUNT = 10; // rate limit for cost control

interface CacheEntry {
  summary: InboxSummary;
  fetchedAt: number;
}

// Per-user cache
const cacheMap: Map<string, CacheEntry> = new Map();

/**
 * Get a user's registered email accounts from Neo4j.
 */
export async function getUserAccounts(userId: string): Promise<EmailAccount[]> {
  const rows = await query<{ id: string; email: string; label: string; businessLine: string }>(
    EMAIL_QUERIES.getUserAccounts,
    { userId },
  );
  return rows.map(r => ({
    id: r.id,
    email: r.email,
    label: r.label,
    businessLine: r.businessLine || 'General',
    active: true,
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
  };
}

/**
 * Get the unified inbox for a user. Uses cache unless force=true or cache is stale.
 */
export async function getInbox(
  userId: string,
  userName: string,
  opts: { force?: boolean; onlyUnread?: boolean; limit?: number } = {},
): Promise<InboxSummary> {
  const now = Date.now();
  const cached = cacheMap.get(userId);

  if (!opts.force && cached && now - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.summary;
  }

  // Load user's accounts from Neo4j
  const accounts = await getUserAccounts(userId);

  if (accounts.length === 0) {
    console.warn(`[inbox] No accounts registered for user ${userId}`);
  }

  // Filter to accounts that have OAuth tokens
  const authorizedAccounts = accounts.filter(a => {
    if (!hasToken(userId, a.id)) {
      console.log(`[inbox] Skipping ${a.label} — no OAuth token`);
      return false;
    }
    return true;
  });

  const allEmails: TriagedEmail[] = [];
  const byAccount: InboxSummary['byAccount'] = {};
  const accountMap: Record<string, EmailAccount> = Object.fromEntries(
    accounts.map(a => [a.id, a]),
  );

  // Fetch from authorized accounts — 3 at a time to avoid rate limits
  const CONCURRENCY = 3;
  const perAccountLimit = Math.min(opts.limit || MAX_EMAILS_PER_ACCOUNT, MAX_EMAILS_PER_ACCOUNT);

  for (let i = 0; i < authorizedAccounts.length; i += CONCURRENCY) {
    const chunk = authorizedAccounts.slice(i, i + CONCURRENCY);

    const results = await Promise.allSettled(
      chunk.map(account =>
        fetchGmailMessages(userId, account, perAccountLimit, opts.onlyUnread || false)
          .then(msgs => ({ account, msgs }))
          .catch(err => {
            console.error(`[inbox] Failed to fetch ${account.id}:`, err.message);
            return { account, msgs: [] as GmailMessage[] };
          }),
      ),
    );

    for (const result of results) {
      if (result.status === 'fulfilled') {
        const { account, msgs } = result.value;

        byAccount[account.id] = {
          label: account.label,
          unread: msgs.filter(m => !m.isRead).length,
          total: msgs.length,
        };

        if (msgs.length > 0) {
          try {
            const rawEmails = msgs.map(toRawEmail);
            const triaged = await triageEmails(rawEmails, accountMap, userName);
            allEmails.push(...triaged);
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
  };

  cacheMap.set(userId, { summary, fetchedAt: now });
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

  const msgs = await fetchGmailMessages(userId, account, MAX_EMAILS_PER_ACCOUNT, false);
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
