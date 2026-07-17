// Winin deposit email fetcher. Uses the platform's existing Gmail
// machinery (OAuth tokens, message fetch) to pull unread messages from
// the user's designated Winin accounting inbox, shape them into the
// dict the Python worker expects, and mark them processed.
//
// The designated accountId is stored in winin_user_config.depositsAccountId.
// This module does NOT read that directly — callers resolve the account
// via getWininUserConfig + getUserAccountsMongo, then pass the
// EmailAccount in. That keeps this file testable and avoids an extra
// db hop per call from the route handlers.

import { google, type gmail_v1 } from 'googleapis';
import { fetchGmailMessages } from '../email/gmail.js';
import { getAuthenticatedClient } from '../email/oauth.js';
import type { EmailAccount } from '../email/accounts.js';

// Gmail `from:` substring-matches on the address — so `from:evertecinc.com`
// matches `info@notifications.evertecinc.com`. Mirror the source-router's
// allowlist exactly so the backfill cannot pull emails the router would
// reject anyway. Updated 2026-05-13 with real production sender domain.
const DEPOSIT_FROM_FILTER =
  '(from:evertecinc.com OR from:athmovil.com OR from:evertec.com OR ' +
  'from:cash.app OR from:square.com OR from:squareup.com)';


// Shape the Python worker consumes — matches tests/fixtures/emails/*.json
// and the EmailSource.fetch_unprocessed() contract in winin_worker.
export interface WininWorkerEmail {
  id:         string;        // Gmail message id (uid) — stable, unique
  from:       string;
  subject:    string;
  receivedAt: string;        // ISO 8601
  body:       string;        // Plain-text body for the regex parser
}


/**
 * Fetch unread messages from a linked account and shape them for the worker.
 *
 * No sender filtering is applied here — the worker's regex parser rejects
 * non-deposit-shaped bodies with a typed EmailParseError, and the orchestrator
 * logs+skips them. In the future this can gain a per-user filter (e.g. pin the
 * expected sender in WininUserConfig) when the inbox volume justifies it.
 */
export async function fetchWorkerDepositEmails(
  userId:  string,
  account: EmailAccount,
  limit = 50,
): Promise<WininWorkerEmail[]> {
  if (account.provider && account.provider !== 'gmail') {
    throw new Error(
      `Winin deposit fetcher supports Gmail only; account ${account.id} is provider=${account.provider}`,
    );
  }
  const messages = await fetchGmailMessages(userId, account, limit, /*onlyUnread*/ true);
  return messages.map(m => ({
    id:         m.uid,
    from:       m.from,
    subject:    m.subject,
    receivedAt: m.receivedAt.toISOString(),
    body:       m.body,
  }));
}


/**
 * Backfill helper — page through ALL deposit-sender emails in the account
 * (read OR unread, all-time), shape them for the ingest graph. Used by the
 * one-shot admin endpoint to rebuild the customer database from history.
 *
 * `hardCap` is the upper bound on total messages returned across all pages.
 * Pagination uses Gmail's nextPageToken; each page is 500 messages (the
 * Gmail API max). On every page, message bodies are fetched in batches of
 * 10 in parallel — mirrors `fetchGmailMessages` to stay rate-limit friendly.
 *
 * Filter is `DEPOSIT_FROM_FILTER` — narrows the inbox to known deposit
 * senders before the (expensive) per-message body fetch.
 */
export async function fetchAllInboxDepositEmails(
  userId:  string,
  account: EmailAccount,
  hardCap: number = 5000,
): Promise<WininWorkerEmail[]> {
  if (account.provider && account.provider !== 'gmail') {
    throw new Error(`Winin backfill supports Gmail only; account ${account.id} is provider=${account.provider}`);
  }
  const auth = await getAuthenticatedClient(userId, account.id);
  const gmail = google.gmail({ version: 'v1', auth });

  const results: WininWorkerEmail[] = [];
  let pageToken: string | undefined;
  let pagesFetched = 0;

  while (results.length < hardCap) {
    pagesFetched++;
    const remaining = hardCap - results.length;
    const pageSize  = Math.min(500, remaining);

    const listResp = await gmail.users.messages.list({
      userId: 'me',
      q:      DEPOSIT_FROM_FILTER,
      maxResults: pageSize,
      pageToken,
    });
    const refs = listResp.data.messages ?? [];
    if (refs.length === 0) break;

    // Fetch metadata + body in batches of 10. We only need headers + body;
    // `format=full` is the cheapest way to get all of them in one call.
    const BATCH = 10;
    for (let i = 0; i < refs.length; i += BATCH) {
      const chunk = refs.slice(i, i + BATCH);
      const settled = await Promise.allSettled(
        chunk.map(ref => fetchBackfillMessage(gmail, ref.id!)),
      );
      for (const s of settled) {
        if (s.status === 'fulfilled' && s.value) results.push(s.value);
      }
    }

    pageToken = listResp.data.nextPageToken ?? undefined;
    if (!pageToken) break;
  }

  return results;
}

async function fetchBackfillMessage(
  gmail: gmail_v1.Gmail,
  messageId: string,
): Promise<WininWorkerEmail | null> {
  const resp = await gmail.users.messages.get({ userId: 'me', id: messageId, format: 'full' });
  const msg = resp.data;
  const hs = msg.payload?.headers ?? [];
  const get = (n: string) => hs.find(h => h.name?.toLowerCase() === n.toLowerCase())?.value ?? '';
  const dateStr = get('Date');
  const receivedAt = dateStr ? new Date(dateStr) : new Date(Number(msg.internalDate));

  // Body: prefer text/plain; fall back to the snippet (Gmail's stripped
  // preview). For ATH-Móvil parser purposes, only the SUBJECT is used —
  // body is just stored on the proposal for audit.
  let body = '';
  const walk = (p: any): void => {
    if (!p) return;
    if (p.mimeType === 'text/plain' && p.body?.data) {
      body += Buffer.from(p.body.data, 'base64url').toString('utf8');
    }
    (p.parts ?? []).forEach(walk);
  };
  walk(msg.payload);
  if (!body) body = msg.snippet ?? '';

  return {
    id:         messageId,
    from:       get('From'),
    subject:    get('Subject') || '(no subject)',
    receivedAt: receivedAt.toISOString(),
    body,
  };
}


/**
 * Remove the UNREAD label on a Gmail message so the same proposal isn't
 * produced twice. Idempotent — calling on an already-read message is a no-op.
 *
 * This is what the worker calls (via the server) after it successfully posts
 * a proposal to the ledger. It plays the same role as
 * FilesystemEmailSource.mark_processed() for the production email source.
 */
export async function markGmailMessageRead(
  userId:    string,
  accountId: string,
  messageId: string,
): Promise<void> {
  if (!messageId) throw new Error('messageId is required');
  // Read-only OBSERVE guard: when WININ_MARK_READ_DISABLED is set, never touch
  // the live mailbox's read state — used to watch the pipeline run against a
  // real inbox (e.g. Carlos's accounting@wininpr) without disrupting his
  // unread-deposit workflow. Idempotency (check_idempotency by messageId) makes
  // re-polling the still-unread email a no-op, so this stays safe.
  if (/^(1|true|yes|on)$/i.test(process.env.WININ_MARK_READ_DISABLED || '')) {
    console.log(`[winin] MARK_READ_DISABLED — leaving ${messageId} unread (observe mode)`);
    return;
  }
  const auth  = await getAuthenticatedClient(userId, accountId);
  const gmail = google.gmail({ version: 'v1', auth });
  await gmail.users.messages.modify({
    userId: 'me',
    id:     messageId,
    requestBody: { removeLabelIds: ['UNREAD'] },
  });
}
