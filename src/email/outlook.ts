// Microsoft Graph API client — fetches Outlook messages using stored OAuth tokens
// Returns the same GmailMessage shape so the triage/persist pipeline is unchanged.

import { getValidAccessToken } from './outlook-oauth.js';
import type { EmailAccount } from './accounts.js';
import type { GmailMessage } from './gmail.js';

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';

/**
 * Fetch recent messages from an Outlook account via Microsoft Graph.
 * Returns GmailMessage shape so the existing triage/persist pipeline works unchanged.
 */
export async function fetchOutlookMessages(
  userId: string,
  account: EmailAccount,
  limit = 50,
  onlyUnread = false,
): Promise<GmailMessage[]> {
  const accessToken = await getValidAccessToken(userId, account.id);

  const filter = onlyUnread ? '&$filter=isRead eq false' : '';
  const select = '$select=id,subject,from,toRecipients,receivedDateTime,isRead,hasAttachments,body,bodyPreview,conversationId';
  const url = `${GRAPH_BASE}/me/messages?$top=${limit}&$orderby=receivedDateTime desc&${select}${filter}`;

  const resp = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!resp.ok) {
    const err = await resp.text();
    throw new Error(`Graph /me/messages failed: ${err}`);
  }

  const data = await resp.json() as any;
  const messages: any[] = data.value || [];

  return messages.map(m => toGmailMessage(m, account));
}

function toGmailMessage(m: any, account: EmailAccount): GmailMessage {
  const fromEmail: string = m.from?.emailAddress?.address || '';
  const fromName: string  = m.from?.emailAddress?.name || fromEmail;
  const to: string = (m.toRecipients || [])
    .map((r: any) => r.emailAddress?.address || '')
    .filter(Boolean)
    .join(', ') || account.email;

  // Strip HTML from body
  const rawBody: string = m.body?.content || '';
  const body = m.body?.contentType === 'html'
    ? rawBody.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    : rawBody.trim();

  const snippet = (m.bodyPreview || body.slice(0, 300)).replace(/\s+/g, ' ').trim();

  return {
    uid: m.id,
    accountId: account.id,
    from: fromEmail,
    fromName,
    to,
    subject: m.subject || '(no subject)',
    body,
    snippet,
    receivedAt: new Date(m.receivedDateTime),
    isRead: m.isRead ?? true,
    hasAttachments: m.hasAttachments ?? false,
    attachmentNames: [],   // skipping attachment download for now — same default as gmail
    attachmentTexts: [],
    threadId: m.conversationId || '',
    labelIds: [],
  };
}
