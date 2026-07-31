// Tests for the Google login LangGraph (src/auth/login-graph.ts).
//
// Design (one-step login, 2026-07-25): login requests the full Gmail scopes and
// connects the inbox in the same step. The graph's persist_gmail_token vs
// skip_gmail_persist branch makes the old "login clobbers the Gmail token" bug
// STRUCTURALLY impossible: a token is written to oauth_tokens ONLY when the grant
// actually carries Gmail scope (and a refresh_token). If LOGIN_SCOPES were ever
// narrowed back to identity-only, the graph routes to skip and the account's real
// full-scope token is left intact.
//
// The real @langchain/langgraph runs here — only the leaf dependencies are mocked —
// so this exercises the actual node wiring and branch conditions.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const saveTokenSpy         = vi.fn(async () => {});
const markHealthySpy       = vi.fn(async () => {});
const upsertUserSpy        = vi.fn(async () => {});
const upsertEmailAccountSpy = vi.fn(async () => {});
const writeSpy             = vi.fn(async () => {});
const getTokenMock         = vi.fn();

const IDENTITY = { email: 'travisedwarddayton@gmail.com', id: '100090060832139151790', name: 'Travis Dayton', picture: '' };
const GMAIL_SCOPE_STR    = 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile';
const IDENTITY_ONLY_STR  = 'https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile';

vi.mock('googleapis', () => {
  class OAuth2 {
    generateAuthUrl() { return 'https://accounts.google.com/o/oauth2/v2/auth?mock'; }
    getToken(code: string) { return getTokenMock(code); }
    setCredentials() { /* no-op */ }
  }
  return {
    google: {
      auth: { OAuth2 },
      oauth2: () => ({ userinfo: { get: async () => ({ data: IDENTITY }) } }),
    },
  };
});

vi.mock('../src/email/oauth.js', () => ({
  saveToken: saveTokenSpy,
  GMAIL_SCOPES: [
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/gmail.modify',
    'https://www.googleapis.com/auth/gmail.send',
    'https://www.googleapis.com/auth/userinfo.email',
  ],
}));
vi.mock('../src/db/mongo.js', () => ({
  upsertUser: upsertUserSpy,
  upsertEmailAccount: upsertEmailAccountSpy,
  markAccountHealthy: markHealthySpy,
}));
vi.mock('../src/graph/driver.js', () => ({ write: writeSpy }));
// The graph now ends with maybe_bind_deposit_source. Stub the store so these
// tests stay about the token branch — and assert the money path is left alone,
// which is the whole point of a personal address signing in.
const getDepositSourceSpy = vi.fn(async () => null as any);
const setDepositSourceSpy = vi.fn(async () => ({}) as any);
vi.mock('../src/winin/user_config.js', () => ({
  getWininDepositSource: getDepositSourceSpy,
  setWininDepositSource: setDepositSourceSpy,
}));
vi.mock('../src/graph/schemas/email.js', () => ({ EMAIL_QUERIES: { registerUser: 'RU', registerEmailAccount: 'REA' } }));
vi.mock('../src/email/outlook-oauth.js', () => ({
  saveOutlookToken: vi.fn(async () => {}),
  getMicrosoftAuthUrl: () => 'https://login.microsoftonline.com/mock',
}));

describe('Google login LangGraph — one-step Gmail connect + clobber guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.GOOGLE_CLIENT_ID = 'test-id';
    process.env.GOOGLE_CLIENT_SECRET = 'test-secret';
    process.env.GOOGLE_LOGIN_REDIRECT_URI = 'https://cao.realtimedata.ai/auth/login/callback';
    delete process.env.WININ_DEPOSIT_MAILBOX;
    getDepositSourceSpy.mockResolvedValue(null as any);
  });

  it('a full-scope login by a NON-deposit address never touches the deposit source', async () => {
    // The 2026-07-31 incident in one assertion: this identity is a legitimate,
    // fully-authorised user of the app, and that is still not authorisation to
    // become the mailbox the money path reads.
    process.env.WININ_DEPOSIT_MAILBOX = 'accounting@wininpr.com';
    getDepositSourceSpy.mockResolvedValue({ _id: 'source', userId: 'u1', accountId: 'accounting-at-wininpr-com', address: 'accounting@wininpr.com', provider: 'gmail' } as any);
    getTokenMock.mockResolvedValue({ tokens: { access_token: 'at', refresh_token: 'rt', expiry_date: 111, token_type: 'Bearer', scope: GMAIL_SCOPE_STR } });
    const { handleLoginCallback } = await import('../src/auth.js');
    await handleLoginCallback('code');

    expect(saveTokenSpy).toHaveBeenCalledTimes(1);   // their own mailbox still connects
    expect(setDepositSourceSpy).not.toHaveBeenCalled();
  });

  it('connects Gmail on login when the grant carries Gmail scope (persist_gmail_token branch)', async () => {
    getTokenMock.mockResolvedValue({ tokens: { access_token: 'at', refresh_token: 'rt', expiry_date: 111, token_type: 'Bearer', scope: GMAIL_SCOPE_STR } });
    const { handleLoginCallback } = await import('../src/auth.js');
    const user = await handleLoginCallback('code');

    expect(saveTokenSpy).toHaveBeenCalledTimes(1);
    const stored = saveTokenSpy.mock.calls[0][2] as any;
    expect(stored.refresh_token).toBe('rt');
    expect(stored.email).toBe(IDENTITY.email);
    expect(markHealthySpy).toHaveBeenCalledTimes(1);       // clears the reauth banner
    expect(upsertUserSpy).toHaveBeenCalledTimes(1);
    expect(upsertEmailAccountSpy).toHaveBeenCalledTimes(1);
    expect(user.email).toBe(IDENTITY.email);
  });

  it('does NOT persist a token when the grant lacks Gmail scope (skip_gmail_persist — the clobber guard)', async () => {
    getTokenMock.mockResolvedValue({ tokens: { access_token: 'at', refresh_token: 'rt', expiry_date: 0, token_type: 'Bearer', scope: IDENTITY_ONLY_STR } });
    const { handleLoginCallback } = await import('../src/auth.js');
    await handleLoginCallback('code');

    expect(saveTokenSpy).not.toHaveBeenCalled();
    expect(markHealthySpy).not.toHaveBeenCalled();
    // identity is still registered even when Gmail isn't connected
    expect(upsertUserSpy).toHaveBeenCalledTimes(1);
    expect(upsertEmailAccountSpy).toHaveBeenCalledTimes(1);
  });

  it('does NOT persist when Gmail scope is granted but there is no refresh_token', async () => {
    getTokenMock.mockResolvedValue({ tokens: { access_token: 'at', expiry_date: 0, token_type: 'Bearer', scope: GMAIL_SCOPE_STR } });
    const { handleLoginCallback } = await import('../src/auth.js');
    await handleLoginCallback('code');
    expect(saveTokenSpy).not.toHaveBeenCalled();
  });

  it('propagates a token-exchange failure as a thrown error (renders "Sign-in failed")', async () => {
    getTokenMock.mockRejectedValue(new Error('invalid_grant'));
    const { handleLoginCallback } = await import('../src/auth.js');
    await expect(handleLoginCallback('code')).rejects.toThrow(/invalid_grant/);
    expect(upsertUserSpy).not.toHaveBeenCalled();   // nothing persisted on a failed exchange
  });
});
