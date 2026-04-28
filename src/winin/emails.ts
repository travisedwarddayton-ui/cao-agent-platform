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

import { google } from 'googleapis';
import { fetchGmailMessages } from '../email/gmail.js';
import { getAuthenticatedClient } from '../email/oauth.js';
import type { EmailAccount } from '../email/accounts.js';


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
  const auth  = await getAuthenticatedClient(userId, accountId);
  const gmail = google.gmail({ version: 'v1', auth });
  await gmail.users.messages.modify({
    userId: 'me',
    id:     messageId,
    requestBody: { removeLabelIds: ['UNREAD'] },
  });
}
