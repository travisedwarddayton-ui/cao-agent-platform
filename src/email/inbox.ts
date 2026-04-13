// Unified inbox — orchestrates Gmail API fetch + AI triage across all active accounts
// Caches results in memory with a TTL, supports force-refresh

import { ACTIVE_ACCOUNTS, EMAIL_ACCOUNTS } from './accounts.js';
import type { EmailAccount } from './accounts.js';
import { fetchGmailMessages } from './gmail.js';
import type { GmailMessage } from './gmail.js';
import { triageEmails } from './triage.js';
import type { TriagedEmail, InboxSummary } from './types.js';

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

interface CacheEntry {
  summary: InboxSummary;
  fetchedAt: number;
}

let cache: CacheEntry | null = null;

const accountMap: Record<string, EmailAccount> = Object.fromEntries(
  EMAIL_ACCOUNTS.map(a => [a.id, a]),
);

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
 * Get the unified inbox. Uses cache unless force=true or cache is stale.
 */
export async function getInbox(
  opts: { force?: boolean; onlyUnread?: boolean; limit?: number } = {},
): Promise<InboxSummary> {
  const now = Date.now();

  if (!opts.force && cache && now - cache.fetchedAt < CACHE_TTL_MS) {
    return cache.summary;
  }

  const allEmails: TriagedEmail[] = [];
  const byAccount: InboxSummary['byAccount'] = {};

  // Fetch from all active accounts — 3 at a time to avoid rate limits
  const CONCURRENCY = 3;
  const accounts = ACTIVE_ACCOUNTS;

  for (let i = 0; i < accounts.length; i += CONCURRENCY) {
    const chunk = accounts.slice(i, i + CONCURRENCY);

    const results = await Promise.allSettled(
      chunk.map(account =>
        fetchGmailMessages(account, opts.limit || 50, opts.onlyUnread || false)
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
            const triaged = await triageEmails(rawEmails, accountMap);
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

  cache = { summary, fetchedAt: now };
  return summary;
}

/**
 * Get emails for a specific account only.
 */
export async function getAccountEmails(accountId: string): Promise<TriagedEmail[]> {
  const account = accountMap[accountId];
  if (!account || !account.active || !account.email) {
    throw new Error(`Account ${accountId} not available`);
  }

  const msgs = await fetchGmailMessages(account, 100, false);
  if (msgs.length === 0) return [];

  return triageEmails(msgs.map(toRawEmail), accountMap);
}

/**
 * Search across cached inbox.
 */
export function searchInbox(query: string): TriagedEmail[] {
  if (!cache) return [];

  const all = [
    ...cache.summary.urgent,
    ...cache.summary.high,
    ...cache.summary.normal,
    ...cache.summary.low,
  ];

  const q = query.toLowerCase();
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
 * Invalidate cache (e.g. after sending reply, marking read).
 */
export function invalidateCache(): void {
  cache = null;
}
