/**
 * Composio IO boundary for Gmail — the ONLY place in cao that talks to Composio.
 *
 * Managed-OAuth Gmail: one account-level Composio API key + a Composio-managed
 * auth config. Connecting Gmail goes through Composio's VERIFIED Google app, so
 * the operator never sees Google's "this app isn't verified" risk screen and cao
 * never has to register/verify its own OAuth app. Composio holds the tokens; we
 * read/reply through Composio's Gmail tools (never googleapis, never a stored
 * refresh token).
 *
 * Ported from the proven contra implementation (src/agents/gmail/composio.ts +
 * src/integrations/composio/connect.ts). Pure IO — no business logic, no
 * persistence. Secrets come from env and are NEVER logged.
 *
 * Env:
 *   COMPOSIO_API_KEY           account API key (x-api-key)
 *   COMPOSIO_GMAIL_AUTH_CONFIG the Composio auth-config id for the Gmail toolkit
 *
 * A cao "user_id" for Composio is a stable per-connection key (we use the winin
 * operator's userId); it namespaces the connected Gmail account inside Composio.
 */
import type { WininWorkerEmail } from '../../winin/emails.js';

const BASE = 'https://backend.composio.dev/api/v3';
const KEY = () => process.env.COMPOSIO_API_KEY ?? '';
const AUTH_CONFIG = () => process.env.COMPOSIO_GMAIL_AUTH_CONFIG ?? '';

/** True only when both env values are present — every caller MUST gate on this
 *  so the existing googleapis/OAuth path stays the default when Composio is off. */
export const composioGmailEnabled = (): boolean => Boolean(KEY() && AUTH_CONFIG());

async function call<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method: init.method ?? 'GET',
    headers: { 'x-api-key': KEY(), 'Content-Type': 'application/json' },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  let json: any;
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  // Note: `path` may embed a user_id but never a secret; the api key is a header.
  if (!res.ok) throw new Error(`composio ${path} ${res.status}: ${text.slice(0, 300)}`);
  return json as T;
}

/** One-click "Sign in with Google" link (Composio's verified app). `callbackUrl`
 *  is where Composio returns the browser after authorization. */
export async function connectLink(userId: string, callbackUrl?: string): Promise<string> {
  if (!composioGmailEnabled()) throw new Error('composio gmail not configured');
  const body: Record<string, unknown> = { auth_config_id: AUTH_CONFIG(), user_id: userId };
  if (callbackUrl) body.callback_url = callbackUrl;
  const d = await call('/connected_accounts/link', { method: 'POST', body });
  const url = d.redirect_url ?? d.redirectUrl;
  if (!url) throw new Error('composio: no redirect_url returned');
  return String(url);
}

export interface GmailConnection { connected: boolean; status: string; id?: string }

/** Is this user's Gmail connected (ACTIVE) in Composio? */
export async function connectionStatus(userId: string): Promise<GmailConnection> {
  const d = await call(`/connected_accounts?user_ids=${encodeURIComponent(userId)}&toolkit_slugs=gmail`);
  const items = d.items ?? (Array.isArray(d) ? d : []);
  const active = items.find((c: any) => c.status === 'ACTIVE') ?? items[0];
  return { connected: active?.status === 'ACTIVE', status: active?.status ?? 'NOT_CONNECTED', id: active?.id };
}

/** The connected Gmail address for this user (via GMAIL_GET_PROFILE). '' if unknown. */
export async function getProfileEmail(userId: string): Promise<string> {
  const d = await call('/tools/execute/GMAIL_GET_PROFILE', {
    method: 'POST',
    body: { user_id: userId, arguments: {} },
  });
  const data = d?.data ?? {};
  return String(data.emailAddress ?? data.response_data?.emailAddress ?? data.email ?? '').toLowerCase();
}

/** Defensive normalizer: Composio's GMAIL_FETCH_EMAILS message → WininWorkerEmail.
 *  Field names vary across Composio versions, so try the known aliases and fall
 *  back safely (a message with no id is dropped by the caller). Exported for tests. */
export function normalizeMessage(m: any): WininWorkerEmail | null {
  const id = String(m.messageId ?? m.message_id ?? m.id ?? '').trim();
  if (!id) return null;
  const ts = m.messageTimestamp ?? m.message_timestamp ?? m.internalDate ?? m.date ?? null;
  let receivedAt: string;
  const parsed = ts != null ? new Date(typeof ts === 'number' ? ts : String(ts)) : null;
  receivedAt = parsed && !isNaN(parsed.getTime()) ? parsed.toISOString() : new Date(0).toISOString();
  const body = String(
    m.messageText ?? m.message_text ?? m.preview?.body ?? m.snippet ?? m.body ?? '',
  );
  return {
    id,
    from:       String(m.sender ?? m.from ?? ''),
    subject:    String(m.subject ?? ''),
    receivedAt,
    body,
  };
}

/** Fetch unread deposit-candidate emails for this user, shaped exactly like
 *  fetchWorkerDepositEmails (drop-in for the winin poller). Reads via Composio's
 *  GMAIL_FETCH_EMAILS — no OAuth token on our side. */
export async function fetchWorkerDepositEmails(
  userId: string,
  limit = 50,
): Promise<WininWorkerEmail[]> {
  const out: WininWorkerEmail[] = [];
  let pageToken: string | undefined;
  // Composio caps per-call max_results; page until we hit `limit` or run dry.
  while (out.length < limit) {
    const args: Record<string, unknown> = {
      max_results: Math.min(25, limit - out.length),
      query: 'is:unread',
    };
    if (pageToken) args.page_token = pageToken;
    const d = await call('/tools/execute/GMAIL_FETCH_EMAILS', {
      method: 'POST',
      body: { user_id: userId, arguments: args },
    });
    const data = d?.data ?? {};
    const raw: any[] = data.messages ?? data.response_data?.messages ?? [];
    for (const m of raw) {
      const norm = normalizeMessage(m);
      if (norm) out.push(norm);
    }
    pageToken = data.nextPageToken ?? data.next_page_token ?? undefined;
    if (!pageToken || raw.length === 0) break;
  }
  return out.slice(0, limit);
}

/** Reply to a Gmail thread via Composio (used by winin confirmation-reply). */
export async function replyToThread(
  userId: string,
  args: { thread_id: string; recipient_email: string; message_body: string },
): Promise<{ id: string; threadId: string }> {
  const d = await call('/tools/execute/GMAIL_REPLY_TO_THREAD', {
    method: 'POST',
    body: { user_id: userId, arguments: args },
  });
  const data = d?.data ?? {};
  return {
    id: String(data.id ?? data.messageId ?? data.response_data?.id ?? 'sent'),
    threadId: String(data.threadId ?? data.thread_id ?? args.thread_id),
  };
}

/** Best-effort mark-as-read: remove the UNREAD label via GMAIL_MODIFY_THREAD_LABELS.
 *  Non-fatal by contract — the ingest graph's check_idempotency (not read-state) is
 *  what actually prevents double-processing, so a failure here never risks a double
 *  deposit. NOTE: the exact Composio action + arg names for label modification must
 *  be confirmed against the live toolkit during the connect dry-run; callers treat
 *  any throw as a soft warning. */
export async function markRead(userId: string, messageId: string): Promise<{ ok: boolean; error?: string }> {
  try {
    await call('/tools/execute/GMAIL_MODIFY_THREAD_LABELS', {
      method: 'POST',
      body: {
        user_id: userId,
        arguments: { message_id: messageId, remove_label_ids: ['UNREAD'] },
      },
    });
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message ?? String(err) };
  }
}
