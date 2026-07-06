// Composio Gmail IO boundary — unit tests with a mocked fetch (no live API).
//
// Proves the managed-OAuth connect link, connection status, profile, message
// normalization/pagination, reply, and best-effort mark-read all speak the
// Composio v3 wire format correctly and stay env-gated. The money path is not
// exercised here — this module is pure IO.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  composioGmailEnabled,
  connectLink,
  connectionStatus,
  getProfileEmail,
  normalizeMessage,
  fetchWorkerDepositEmails,
  replyToThread,
  markRead,
} from '../src/integrations/composio/gmail.js';

const realFetch = globalThis.fetch;

/** Queue-based fake fetch: each call shifts the next scripted response. */
function mockFetch(responses: Array<{ status?: number; body: unknown }>) {
  const calls: Array<{ url: string; init: any; parsedBody: any }> = [];
  const fn = vi.fn(async (url: any, init: any) => {
    calls.push({ url: String(url), init, parsedBody: init?.body ? JSON.parse(init.body) : undefined });
    const r = responses.shift() ?? { body: {} };
    return {
      ok: (r.status ?? 200) < 400,
      status: r.status ?? 200,
      text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)),
    } as Response;
  });
  (globalThis as any).fetch = fn;
  return { fn, calls };
}

beforeEach(() => {
  process.env.COMPOSIO_API_KEY = 'test-key';
  process.env.COMPOSIO_GMAIL_AUTH_CONFIG = 'ac_test';
});
afterEach(() => {
  (globalThis as any).fetch = realFetch;
  delete process.env.COMPOSIO_API_KEY;
  delete process.env.COMPOSIO_GMAIL_AUTH_CONFIG;
  vi.restoreAllMocks();
});

// ─── env gating ──────────────────────────────────────────────────────────────

describe('composioGmailEnabled', () => {
  it('true only when both key + auth config are set', () => {
    expect(composioGmailEnabled()).toBe(true);
    delete process.env.COMPOSIO_GMAIL_AUTH_CONFIG;
    expect(composioGmailEnabled()).toBe(false);
    delete process.env.COMPOSIO_API_KEY;
    expect(composioGmailEnabled()).toBe(false);
  });
});

// ─── connect link (the verified-app sign-in) ───────────────────────────────────

describe('connectLink', () => {
  it('POSTs the auth_config_id + user_id + callback and returns the redirect url', async () => {
    const { calls } = mockFetch([{ body: { redirect_url: 'https://accounts.google.com/o/oauth2/...' } }]);
    const url = await connectLink('user-1', 'https://cao.local/cb');
    expect(url).toMatch(/accounts\.google\.com/);
    expect(calls[0].url).toBe('https://backend.composio.dev/api/v3/connected_accounts/link');
    expect(calls[0].init.headers['x-api-key']).toBe('test-key');
    expect(calls[0].parsedBody).toEqual({
      auth_config_id: 'ac_test', user_id: 'user-1', callback_url: 'https://cao.local/cb',
    });
  });

  it('throws when not configured', async () => {
    delete process.env.COMPOSIO_API_KEY;
    await expect(connectLink('user-1')).rejects.toThrow(/not configured/);
  });

  it('throws when Composio returns no redirect url', async () => {
    mockFetch([{ body: {} }]);
    await expect(connectLink('user-1')).rejects.toThrow(/no redirect_url/);
  });

  it('surfaces a non-2xx as an error (never a silent success)', async () => {
    mockFetch([{ status: 401, body: { error: 'bad key' } }]);
    await expect(connectLink('user-1')).rejects.toThrow(/composio .*401/);
  });
});

// ─── connection status + profile ───────────────────────────────────────────────

describe('connectionStatus', () => {
  it('reports connected when an ACTIVE account exists', async () => {
    mockFetch([{ body: { items: [{ id: 'ca_1', status: 'ACTIVE' }] } }]);
    expect(await connectionStatus('user-1')).toEqual({ connected: true, status: 'ACTIVE', id: 'ca_1' });
  });
  it('reports not-connected when the account is INITIATED (mid-flow)', async () => {
    mockFetch([{ body: { items: [{ id: 'ca_1', status: 'INITIATED' }] } }]);
    const s = await connectionStatus('user-1');
    expect(s.connected).toBe(false);
    expect(s.status).toBe('INITIATED');
  });
  it('reports NOT_CONNECTED on empty', async () => {
    mockFetch([{ body: { items: [] } }]);
    expect((await connectionStatus('user-1')).connected).toBe(false);
  });
});

describe('getProfileEmail', () => {
  it('lowercases the connected address across response shapes', async () => {
    mockFetch([{ body: { data: { emailAddress: 'Ops@Business.COM' } } }]);
    expect(await getProfileEmail('user-1')).toBe('ops@business.com');
  });
});

// ─── message normalization ─────────────────────────────────────────────────────

describe('normalizeMessage', () => {
  it('maps Composio field aliases to WininWorkerEmail', () => {
    const n = normalizeMessage({
      messageId: 'm1', sender: 'ATH <noreply@ath.pr>', subject: 'Deposit',
      messageTimestamp: '2026-07-06T10:00:00Z', messageText: 'You received $23.00',
    });
    expect(n).toEqual({
      id: 'm1', from: 'ATH <noreply@ath.pr>', subject: 'Deposit',
      receivedAt: '2026-07-06T10:00:00.000Z', body: 'You received $23.00',
    });
  });
  it('returns null when there is no id (dropped by callers)', () => {
    expect(normalizeMessage({ subject: 'x' })).toBeNull();
  });
  it('falls back to epoch on an unparseable timestamp (never NaN/throw)', () => {
    const n = normalizeMessage({ id: 'm2', messageTimestamp: 'not-a-date' });
    expect(n?.receivedAt).toBe(new Date(0).toISOString());
  });
  it('uses snippet/preview when messageText is absent', () => {
    expect(normalizeMessage({ id: 'm3', preview: { body: 'p' } })?.body).toBe('p');
    expect(normalizeMessage({ id: 'm4', snippet: 's' })?.body).toBe('s');
  });
});

// ─── fetch (pagination + limit + drop-bad) ─────────────────────────────────────

describe('fetchWorkerDepositEmails', () => {
  it('normalizes, drops id-less rows, and respects the limit across pages', async () => {
    mockFetch([
      { body: { data: { messages: [
        { messageId: 'a', subject: 'A', messageText: 'a' },
        { subject: 'no-id — dropped' },
        { messageId: 'b', subject: 'B', messageText: 'b' },
      ], nextPageToken: 'p2' } } },
      { body: { data: { messages: [{ messageId: 'c', subject: 'C', messageText: 'c' }], nextPageToken: null } } },
    ]);
    const out = await fetchWorkerDepositEmails('user-1', 50);
    expect(out.map(m => m.id)).toEqual(['a', 'b', 'c']);
  });

  it('queries is:unread and pages via page_token', async () => {
    const { calls } = mockFetch([
      { body: { data: { messages: [{ messageId: 'a' }], nextPageToken: 'p2' } } },
      { body: { data: { messages: [{ messageId: 'b' }], nextPageToken: null } } },
    ]);
    await fetchWorkerDepositEmails('user-1', 50);
    expect(calls[0].parsedBody.arguments.query).toBe('is:unread');
    expect(calls[1].parsedBody.arguments.page_token).toBe('p2');
  });

  it('stops at the limit even if more pages exist', async () => {
    mockFetch([
      { body: { data: { messages: [{ messageId: 'a' }, { messageId: 'b' }], nextPageToken: 'p2' } } },
    ]);
    const out = await fetchWorkerDepositEmails('user-1', 2);
    expect(out).toHaveLength(2);
  });
});

// ─── reply + mark-read ─────────────────────────────────────────────────────────

describe('replyToThread', () => {
  it('executes GMAIL_REPLY_TO_THREAD and returns ids', async () => {
    const { calls } = mockFetch([{ body: { data: { id: 'sent-1', threadId: 't1' } } }]);
    const r = await replyToThread('user-1', { thread_id: 't1', recipient_email: 'c@x.com', message_body: 'ok' });
    expect(r).toEqual({ id: 'sent-1', threadId: 't1' });
    expect(calls[0].url).toMatch(/GMAIL_REPLY_TO_THREAD$/);
    expect(calls[0].parsedBody).toEqual({
      user_id: 'user-1',
      arguments: { thread_id: 't1', recipient_email: 'c@x.com', message_body: 'ok' },
    });
  });
});

describe('markRead', () => {
  it('returns ok on success', async () => {
    mockFetch([{ body: { data: {} } }]);
    expect(await markRead('user-1', 'm1')).toEqual({ ok: true });
  });
  it('is non-fatal: returns {ok:false,error} instead of throwing', async () => {
    mockFetch([{ status: 500, body: { error: 'boom' } }]);
    const r = await markRead('user-1', 'm1');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/500/);
  });
});
