// Email send — routes to Gmail API or Microsoft Graph based on account provider
// Gmail: MIME-encoded message sent via googleapis
// Outlook: Microsoft Graph /me/messages/{id}/reply

import { google } from 'googleapis';
import { getAuthenticatedClient } from './oauth.js';
import { getValidAccessToken } from './outlook-oauth.js';

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';

export interface FullEmailMessage {
  uid: string;
  accountId: string;
  provider: string;
  from: string;
  fromName: string;
  to: string;
  subject: string;
  // Plain text — used by triage prompts, draft-reply LLM context, search.
  body: string;
  // Raw HTML when the source email had a text/html part. Empty string otherwise.
  // Rendered in a sandboxed iframe by the dashboard so formatting/images survive.
  bodyHtml: string;
  receivedAt: string;
  threadId: string;       // Gmail threadId or Outlook conversationId
  messageId?: string;     // RFC 2822 Message-ID header (Gmail only, for In-Reply-To)
  suggestedReply?: string;
}

// ─── Fetch full message ───────────────────────────────────────────────────────

export async function fetchFullMessage(
  userId: string,
  accountId: string,
  uid: string,
  provider: string,
): Promise<FullEmailMessage> {
  if (provider === 'outlook') {
    return fetchOutlookMessage(userId, accountId, uid);
  }
  return fetchGmailMessage(userId, accountId, uid);
}

async function fetchGmailMessage(
  userId: string,
  accountId: string,
  uid: string,
): Promise<FullEmailMessage> {
  const auth = await getAuthenticatedClient(userId, accountId);
  const gmail = google.gmail({ version: 'v1', auth });

  const resp = await gmail.users.messages.get({
    userId: 'me',
    id: uid,
    format: 'full',
  });

  const msg = resp.data;
  const headers = msg.payload?.headers || [];
  const getHeader = (name: string) =>
    headers.find((h: any) => h.name?.toLowerCase() === name.toLowerCase())?.value || '';

  const fromRaw = getHeader('From');
  const { name: fromName, email: fromEmail } = parseAddress(fromRaw);

  const { text: body, html: bodyHtml } = extractGmailBody(msg.payload);

  return {
    uid,
    accountId,
    provider: 'gmail',
    from: fromEmail,
    fromName,
    to: getHeader('To'),
    subject: getHeader('Subject') || '(no subject)',
    body,
    bodyHtml,
    receivedAt: new Date(Number(msg.internalDate)).toISOString(),
    threadId: msg.threadId || '',
    messageId: getHeader('Message-ID'),
  };
}

async function fetchOutlookMessage(
  userId: string,
  accountId: string,
  uid: string,
): Promise<FullEmailMessage> {
  const accessToken = await getValidAccessToken(userId, accountId);
  const url = `${GRAPH_BASE}/me/messages/${uid}?$select=id,subject,from,toRecipients,receivedDateTime,body,conversationId,internetMessageId`;

  const resp = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!resp.ok) throw new Error(`Graph fetch message failed: ${await resp.text()}`);
  const m = await resp.json() as any;

  const fromEmail = m.from?.emailAddress?.address || '';
  const fromName  = m.from?.emailAddress?.name || fromEmail;
  const to = (m.toRecipients || []).map((r: any) => r.emailAddress?.address).join(', ');
  const rawBody = m.body?.content || '';
  const isHtml = m.body?.contentType === 'html';
  const body = isHtml
    ? rawBody.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    : rawBody.trim();
  const bodyHtml = isHtml ? rawBody : '';

  return {
    uid,
    accountId,
    provider: 'outlook',
    from: fromEmail,
    fromName,
    to,
    subject: m.subject || '(no subject)',
    body,
    bodyHtml,
    receivedAt: m.receivedDateTime,
    threadId: m.conversationId || '',
    messageId: m.internetMessageId,
  };
}

// ─── Send reply ───────────────────────────────────────────────────────────────

export async function sendReply(
  userId: string,
  accountId: string,
  uid: string,
  provider: string,
  opts: {
    to: string;
    subject: string;
    threadId: string;
    messageId?: string;
    replyBody: string;
    fromEmail: string;
  },
): Promise<void> {
  if (provider === 'outlook') {
    await sendOutlookReply(userId, accountId, uid, opts.replyBody);
  } else {
    await sendGmailReply(userId, accountId, opts);
  }
}

async function sendGmailReply(
  userId: string,
  accountId: string,
  opts: {
    to: string;
    subject: string;
    threadId: string;
    messageId?: string;
    replyBody: string;
    fromEmail: string;
  },
): Promise<void> {
  const auth = await getAuthenticatedClient(userId, accountId);
  const gmail = google.gmail({ version: 'v1', auth });

  const subject = opts.subject.startsWith('Re:') ? opts.subject : `Re: ${opts.subject}`;
  const inReplyTo = opts.messageId ? `\r\nIn-Reply-To: ${opts.messageId}\r\nReferences: ${opts.messageId}` : '';

  const mimeLines = [
    `To: ${opts.to}`,
    `Subject: ${subject}`,
    `Content-Type: text/plain; charset=utf-8`,
    inReplyTo,
    '',
    opts.replyBody,
  ].filter(l => l !== undefined);

  const raw = Buffer.from(mimeLines.join('\r\n')).toString('base64url');

  await gmail.users.messages.send({
    userId: 'me',
    requestBody: { raw, threadId: opts.threadId },
  });
}

async function sendOutlookReply(
  userId: string,
  accountId: string,
  uid: string,
  replyBody: string,
): Promise<void> {
  const accessToken = await getValidAccessToken(userId, accountId);

  // Graph API: reply directly on the message
  const resp = await fetch(`${GRAPH_BASE}/me/messages/${uid}/reply`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ comment: replyBody }),
  });

  if (!resp.ok) {
    const err = await resp.text();
    throw new Error(`Graph send reply failed: ${err}`);
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function parseAddress(raw: string): { name: string; email: string } {
  const match = raw.match(/^"?([^"<]+?)"?\s*<([^>]+)>$/);
  if (match) return { name: match[1].trim(), email: match[2].trim() };
  return { name: raw.trim(), email: raw.trim() };
}

// Returns BOTH the plain-text body (used by LLM/triage/search) AND the raw HTML
// (rendered in the dashboard's sandboxed iframe). HTML is preserved as-is so the
// modal can show real formatting; the text is derived by stripping tags when
// only an HTML part is available, matching what the prior behaviour produced.
function extractGmailBody(payload: any): { text: string; html: string } {
  const empty = { text: '', html: '' };
  if (!payload) return empty;

  // Single-part message — body sits directly on payload.
  if (payload.body?.data) {
    const decoded = Buffer.from(payload.body.data, 'base64url').toString('utf-8');
    if (payload.mimeType === 'text/html') {
      return { text: stripHtml(decoded), html: decoded };
    }
    return { text: decoded, html: '' };
  }

  // Multipart — prefer parts where text + html sit side by side.
  if (payload.parts) {
    const textPart = payload.parts.find((p: any) => p.mimeType === 'text/plain');
    const htmlPart = payload.parts.find((p: any) => p.mimeType === 'text/html');
    const text = textPart?.body?.data
      ? Buffer.from(textPart.body.data, 'base64url').toString('utf-8')
      : '';
    const html = htmlPart?.body?.data
      ? Buffer.from(htmlPart.body.data, 'base64url').toString('utf-8')
      : '';

    if (text || html) {
      return { text: text || stripHtml(html), html };
    }

    // Nested multipart (e.g. multipart/related wrapping multipart/alternative).
    for (const part of payload.parts) {
      const inner = extractGmailBody(part);
      if (inner.text || inner.html) return inner;
    }
  }

  return empty;
}

function stripHtml(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}
