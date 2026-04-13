// Gmail API client — uses per-account OAuth2 tokens
// Tokens are stored in tokens/<accountId>.token.json after one-time consent

import { google, gmail_v1 } from 'googleapis';
import { getAuthenticatedClient } from './oauth.js';
import type { EmailAccount } from './accounts.js';

export interface GmailMessage {
  uid: string;
  accountId: string;
  from: string;
  fromName: string;
  to: string;
  subject: string;
  body: string;
  snippet: string;
  receivedAt: Date;
  isRead: boolean;
  hasAttachments: boolean;
  attachmentNames: string[];
  threadId: string;
  labelIds: string[];
}

/**
 * Fetch recent messages from a Gmail account using stored OAuth token.
 */
export async function fetchGmailMessages(
  userId: string,
  account: EmailAccount,
  limit = 50,
  onlyUnread = false,
): Promise<GmailMessage[]> {
  const auth = getAuthenticatedClient(userId, account.id);
  const gmail = google.gmail({ version: 'v1', auth });

  const q = onlyUnread ? 'is:unread in:inbox' : 'in:inbox';

  const listResp = await gmail.users.messages.list({
    userId: 'me',
    q,
    maxResults: limit,
  });

  const messageRefs = listResp.data.messages || [];
  if (messageRefs.length === 0) return [];

  // Fetch full message details in parallel batches of 10
  const BATCH = 10;
  const results: GmailMessage[] = [];

  for (let i = 0; i < messageRefs.length; i += BATCH) {
    const chunk = messageRefs.slice(i, i + BATCH);
    const fetched = await Promise.allSettled(
      chunk.map(ref => fetchSingleMessage(gmail, ref.id!, account)),
    );
    for (const r of fetched) {
      if (r.status === 'fulfilled' && r.value) {
        results.push(r.value);
      }
    }
  }

  return results.sort((a, b) => b.receivedAt.getTime() - a.receivedAt.getTime());
}

async function fetchSingleMessage(
  gmail: gmail_v1.Gmail,
  messageId: string,
  account: EmailAccount,
): Promise<GmailMessage | null> {
  try {
    const resp = await gmail.users.messages.get({
      userId: 'me',
      id: messageId,
      format: 'full',
    });

    const msg = resp.data;
    const headers = msg.payload?.headers || [];

    const getHeader = (name: string) =>
      headers.find(h => h.name?.toLowerCase() === name.toLowerCase())?.value || '';

    const fromRaw = getHeader('From');
    const { name: fromName, email: fromEmail } = parseEmailAddress(fromRaw);
    const subject = getHeader('Subject') || '(no subject)';
    const to = getHeader('To') || account.email;
    const dateStr = getHeader('Date');
    const receivedAt = dateStr ? new Date(dateStr) : new Date(Number(msg.internalDate));

    const isRead = !(msg.labelIds || []).includes('UNREAD');
    const labelIds = msg.labelIds || [];
    const body = extractBody(msg.payload);
    const snippet = (msg.snippet || body.slice(0, 300)).replace(/\s+/g, ' ').trim();
    const attachmentNames = extractAttachmentNames(msg.payload);

    return {
      uid: messageId,
      accountId: account.id,
      from: fromEmail,
      fromName,
      to,
      subject,
      body,
      snippet,
      receivedAt,
      isRead,
      hasAttachments: attachmentNames.length > 0,
      attachmentNames,
      threadId: msg.threadId || '',
      labelIds,
    };
  } catch (err: any) {
    console.warn(`[gmail] Failed to fetch message ${messageId}:`, err.message);
    return null;
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function parseEmailAddress(raw: string): { name: string; email: string } {
  const match = raw.match(/^"?([^"<]+?)"?\s*<([^>]+)>$/);
  if (match) return { name: match[1].trim(), email: match[2].trim() };
  return { name: raw.trim(), email: raw.trim() };
}

function extractBody(payload: gmail_v1.Schema$MessagePart | undefined): string {
  if (!payload) return '';

  if (payload.body?.data) {
    return Buffer.from(payload.body.data, 'base64url').toString('utf-8')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  if (payload.parts) {
    const textPart = payload.parts.find(p => p.mimeType === 'text/plain');
    if (textPart?.body?.data) {
      return Buffer.from(textPart.body.data, 'base64url').toString('utf-8');
    }
    const htmlPart = payload.parts.find(p => p.mimeType === 'text/html');
    if (htmlPart?.body?.data) {
      return Buffer.from(htmlPart.body.data, 'base64url').toString('utf-8')
        .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    }
    for (const part of payload.parts) {
      const text = extractBody(part);
      if (text) return text;
    }
  }

  return '';
}

function extractAttachmentNames(payload: gmail_v1.Schema$MessagePart | undefined): string[] {
  if (!payload) return [];
  const names: string[] = [];
  if (payload.filename && payload.body?.attachmentId) names.push(payload.filename);
  if (payload.parts) {
    for (const part of payload.parts) names.push(...extractAttachmentNames(part));
  }
  return names;
}
