// Gmail API client — uses per-account OAuth2 tokens.
// Tokens live in the `oauth_tokens` MongoDB collection after one-time consent
// (see docs/oauth-tokens.md).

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
  attachmentTexts: string[]; // extracted text content from readable attachments
  threadId: string;
  labelIds: string[];
}

// File types we can extract text from
const TEXT_MIME_TYPES = new Set([
  'text/plain',
  'text/csv',
  'text/html',
  'text/xml',
  'application/json',
  'application/xml',
  'application/csv',
]);

// Max attachment size to extract (50KB — keeps embedding costs down)
const MAX_ATTACHMENT_BYTES = 50 * 1024;

/**
 * Fetch recent messages from a Gmail account using stored OAuth token.
 */
export async function fetchGmailMessages(
  userId: string,
  account: EmailAccount,
  limit = 50,
  onlyUnread = false,
): Promise<GmailMessage[]> {
  const auth = await getAuthenticatedClient(userId, account.id);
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

    // Extract text content from readable attachments
    const attachmentTexts = await extractAttachmentTexts(gmail, messageId, msg.payload);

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
      attachmentTexts,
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

/**
 * Download and extract text from readable attachments (text, CSV, HTML, JSON).
 * Skips binary files (images, PDFs, zips) and large attachments.
 */
async function extractAttachmentTexts(
  gmail: gmail_v1.Gmail,
  messageId: string,
  payload: gmail_v1.Schema$MessagePart | undefined,
): Promise<string[]> {
  const texts: string[] = [];
  if (!payload) return texts;

  const parts = collectAttachmentParts(payload);

  for (const part of parts) {
    if (!part.body?.attachmentId || !part.mimeType) continue;

    // Only extract text-based files
    const isText = TEXT_MIME_TYPES.has(part.mimeType) ||
      part.filename?.endsWith('.txt') ||
      part.filename?.endsWith('.csv') ||
      part.filename?.endsWith('.json') ||
      part.filename?.endsWith('.xml') ||
      part.filename?.endsWith('.md');

    if (!isText) continue;

    // Skip large attachments
    if (part.body.size && part.body.size > MAX_ATTACHMENT_BYTES) continue;

    try {
      const attachment = await gmail.users.messages.attachments.get({
        userId: 'me',
        messageId,
        id: part.body.attachmentId,
      });

      if (attachment.data.data) {
        let content = Buffer.from(attachment.data.data, 'base64url').toString('utf-8');

        // Strip HTML tags if it's an HTML attachment
        if (part.mimeType === 'text/html') {
          content = content.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        }

        // Truncate to keep embedding size reasonable
        if (content.length > 5000) {
          content = content.slice(0, 5000) + '... [truncated]';
        }

        if (content.trim()) {
          texts.push(`[Attachment: ${part.filename || 'unnamed'}]\n${content.trim()}`);
        }
      }
    } catch (err: any) {
      console.warn(`[gmail] Failed to download attachment ${part.filename}:`, err.message);
    }
  }

  return texts;
}

/** Recursively collect all attachment parts from a message payload */
function collectAttachmentParts(payload: gmail_v1.Schema$MessagePart): gmail_v1.Schema$MessagePart[] {
  const parts: gmail_v1.Schema$MessagePart[] = [];
  if (payload.filename && payload.body?.attachmentId) {
    parts.push(payload);
  }
  if (payload.parts) {
    for (const part of payload.parts) {
      parts.push(...collectAttachmentParts(part));
    }
  }
  return parts;
}
